import { UseInterceptors, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { ChatService } from './chat.service';
import { AuthService } from '../auth/auth.service';
import { ChatMessageRequest } from './dto/chat-message-request.dto';
import { MessageType } from './dto/message-type.enum';
import { LoggingUtil } from '../common/logging.util';
import { ChatNotificationService } from './chat-notification.service';
import { MetricsService } from '../telemetry/metrics.service';
import {
  markSocketEventFailed,
  SocketEventInterceptor,
  toEventLabel,
  traceSocketEvent,
} from '../telemetry/socket-event';

interface ClientData {
  memberId: number;
  nickname: string;
  token: string;
}

@UsePipes(new ValidationPipe({ transform: true }))
@UseInterceptors(SocketEventInterceptor)
@WebSocketGateway({ cors: true, namespace: '/api/chat' })
export class ChatGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server: Namespace;

  constructor(
    private readonly chatService: ChatService,
    private readonly authService: AuthService,
    private readonly chatNotificationService: ChatNotificationService,
    private readonly metrics: MetricsService,
  ) {}

  afterInit(server: Namespace) {
    this.server = server;
    this.chatNotificationService.setServer(server);
    this.metrics.trackConnections(() => server.sockets.size);
    server.use((socket, next) => {
      const token = String(socket.handshake.auth.token ?? '');
      if (!token) {
        next(new Error('토큰을 찾을 수 없습니다'));
        return;
      }
      this.authService
        .validateToken(token)
        .then((memberInfo) => {
          (socket.data as ClientData).memberId = memberInfo.memberId;
          (socket.data as ClientData).nickname = memberInfo.nickname;
          (socket.data as ClientData).token = token;
          next();
        })
        .catch((error: unknown) => {
          next(error instanceof Error ? error : new Error('인증 실패'));
        });
    });
    LoggingUtil.log('ChatGateway', '서버 초기화 완료');
  }

  handleConnection(client: Socket): void {
    const { memberId, token } = client.data as ClientData;
    if (memberId !== undefined && memberId !== null) {
      void client.join(`memberId=${memberId}`);
    }
    // 처리기가 없는 이벤트는 Nest 가 조용히 버리므로 여기서만 집계한다.
    client.onAny((event: unknown) => {
      if (toEventLabel(event) === 'other') {
        this.metrics.recordEvent('other', 'ignored');
      }
    });
    LoggingUtil.log('ChatGateway', `클라이언트 연결 성공: ${client.id}`);
    void traceSocketEvent(this.metrics, 'connect', () =>
      this.joinMyRooms(client, token),
    );
  }

  /**
   * 참여 중인 모든 방에 자동 join 한다.
   *
   * 메시지와 방 목록 갱신은 `roomId=` 룸으로만 발행되므로, 채팅방 화면에 들어가지
   * 않은 사용자도 받으려면 연결 시점에 join 되어 있어야 한다. 재연결 이후 복구도
   * 이 경로로 이루어진다. 클라이언트의 `joinRoom` 은 새로 만든 방을 위해 그대로 둔다.
   */
  private async joinMyRooms(client: Socket, token: string): Promise<void> {
    if (!token) {
      return;
    }
    try {
      const roomIds = await this.chatService.fetchJoinedRoomIds(token);
      if (!client.connected) {
        return;
      }
      for (const roomId of roomIds) {
        void client.join(`roomId=${roomId}`);
      }
      LoggingUtil.log(
        'ChatGateway',
        `참여 방 자동 join: clientId=${client.id}, count=${roomIds.length}`,
      );
    } catch (error) {
      markSocketEventFailed(error);
      // 조회 실패해도 연결은 유지한다. 클라이언트가 joinRoom 을 보내면 종전대로 동작한다.
      LoggingUtil.error(
        'ChatGateway',
        `참여 방 자동 join 실패: clientId=${client.id}`,
        error,
      );
    }
  }

  handleDisconnect(client: Socket) {
    this.metrics.recordEvent('disconnect', 'success');
    LoggingUtil.log('ChatGateway', `클라이언트 연결 해제: ${client.id}`);
  }

  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @MessageBody() roomId: unknown,
    @ConnectedSocket() client: Socket,
  ): Promise<void> {
    this.assertAuthenticated(client);
    const id = Number(roomId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new WsException('유효하지 않은 roomId입니다');
    }
    const { token } = client.data as ClientData;
    const roomIds = await this.chatService.fetchJoinedRoomIds(token);
    if (!roomIds.includes(id)) {
      throw new WsException('참여 중인 채팅방이 아닙니다');
    }
    await client.join(`roomId=${id}`);
    LoggingUtil.log(
      'ChatGateway',
      `클라이언트 방 참여: clientId=${client.id}, roomId=${id}`,
    );
  }

  /**
   * @deprecated 방에서 실제로 내보내지 않는다.
   *
   * 연결 시 참여 중인 모든 방에 자동 join 하므로, 소켓은 연결 수명 동안 자신이
   * 참여한 방에 계속 머물러야 한다. 화면을 벗어났다고 방에서 내보내면 목록 화면에
   * 있는 동안 새 메시지와 방 목록 갱신을 받지 못한다.
   *
   * 클라이언트가 화면 언마운트 시 계속 보내고 있어 핸들러 자체는 남겨 둔다.
   */
  @SubscribeMessage('leaveRoom')
  handleLeaveRoom(
    @MessageBody() roomId: unknown,
    @ConnectedSocket() client: Socket,
  ): void {
    this.assertAuthenticated(client);
    const id = Number(roomId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new WsException('유효하지 않은 roomId입니다');
    }
    LoggingUtil.log(
      'ChatGateway',
      `방 퇴장 요청 무시(자동 join 유지): clientId=${client.id}, roomId=${id}`,
    );
  }

  @SubscribeMessage('sendMessage')
  async handleMessage(
    @MessageBody() message: ChatMessageRequest,
    @ConnectedSocket() client: Socket,
  ): Promise<void> {
    this.assertAuthenticated(client);

    if (message.messageType === MessageType.TEXT && !message.content) {
      throw new WsException('TEXT 메시지에는 content가 필요합니다');
    }
    if (
      message.messageType === MessageType.IMAGE &&
      (!message.imageIds || message.imageIds.length === 0)
    ) {
      throw new WsException('IMAGE 메시지에는 imageIds가 필요합니다');
    }

    LoggingUtil.log(
      'ChatGateway',
      `메시지 수신: clientId=${client.id}, roomId=${message.roomId}`,
    );
    try {
      const { memberId, nickname, token } = client.data as ClientData;
      const { response, duplicate } = await this.chatService.sendMessage(
        message,
        memberId,
        nickname,
        token,
      );

      const roomKey = `roomId=${message.roomId}`;

      client.emit('receiveMessage', { ...response, isMine: true });
      // 재전송이면 방에는 이미 나갔으므로 보낸 본인에게만 다시 echo 한다.
      if (duplicate) {
        return;
      }
      client.to(roomKey).emit('receiveMessage', { ...response, isMine: false });

      this.server.in(roomKey).emit('updateRoomList', {
        roomId: response.roomId,
        lastMessage: response.content,
        lastMessageType: response.messageType,
        lastMessageTime: response.createdAt,
      });
    } catch (error) {
      markSocketEventFailed(error);
      LoggingUtil.error(
        'ChatGateway',
        `메시지 처리 실패: clientId=${client.id}, roomId=${message.roomId}`,
        error,
      );
      client.emit('error', {
        message: error instanceof Error ? error.message : '메시지 전송 실패',
      });
    }
  }

  private assertAuthenticated(client: Socket): void {
    const memberId = (client.data as ClientData).memberId;
    if (memberId === undefined || memberId === null) {
      LoggingUtil.error('ChatGateway', `미인증 클라이언트: ${client.id}`);
      throw new WsException('인증되지 않은 클라이언트입니다');
    }
  }
}
