import {
  BeforeApplicationShutdown,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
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
import axios from 'axios';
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

const ROOM_JOIN_MAX_ATTEMPTS = 3;
const ROOM_JOIN_RETRY_DELAY_MS = 200;
export const DRAIN_BATCH_SIZE = 50;
export const DRAIN_BATCH_INTERVAL_MS = 200;
export const DRAIN_MAX_DURATION_MS = 10_000;

interface ClientData {
  memberId: number;
  nickname: string;
  token: string;
}

@UsePipes(new ValidationPipe({ transform: true }))
@UseInterceptors(SocketEventInterceptor)
@WebSocketGateway({ cors: true, namespace: '/api/chat' })
export class ChatGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    BeforeApplicationShutdown
{
  @WebSocketServer() server: Namespace;

  private isDraining = false;
  private readonly inFlightMessages = new Set<Promise<void>>();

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
      void this.authenticateAndJoinRooms(socket, next);
    });
    LoggingUtil.log('ChatGateway', '서버 초기화 완료');
  }

  private async authenticateAndJoinRooms(
    socket: Socket,
    next: (err?: Error) => void,
  ): Promise<void> {
    if (this.isDraining) {
      // 종료 중 새 연결을 거부(next(err))하면 socket.io v4 클라이언트가 자동 재연결하지 않으므로 연결을 끊는다.
      socket.conn.close();
      next();
      return;
    }

    const token = String(socket.handshake.auth.token ?? '');
    if (!token) {
      next(new Error('토큰을 찾을 수 없습니다'));
      return;
    }

    let memberInfo: { memberId: number; nickname: string };
    try {
      memberInfo = await this.authService.validateToken(token);
    } catch (error: unknown) {
      next(error instanceof Error ? error : new Error('인증 실패'));
      return;
    }

    if (this.isDraining || socket.conn.readyState !== 'open') {
      socket.conn.close();
      next();
      return;
    }

    (socket.data as ClientData).memberId = memberInfo.memberId;
    (socket.data as ClientData).nickname = memberInfo.nickname;
    (socket.data as ClientData).token = token;

    try {
      const joined = await traceSocketEvent(this.metrics, 'connect', () =>
        this.joinMyRooms(socket, memberInfo.memberId, token),
      );
      if (!joined || this.isDraining || socket.conn.readyState !== 'open') {
        socket.conn.close();
      }
      next();
    } catch (error: unknown) {
      LoggingUtil.error(
        'ChatGateway',
        `참여 방 자동 join 실패: clientId=${socket.id}`,
        error,
      );
      // socket.io v4는 미들웨어 거부(next(err)) 시 자동 재연결하지 않으므로 연결을 끊어 백오프 재연결을 유도한다.
      socket.conn.close();
      next();
    }
  }

  handleConnection(client: Socket): void {
    // 처리기가 없는 이벤트는 Nest 가 조용히 버리므로 여기서만 집계한다.
    client.onAny((event: unknown) => {
      if (toEventLabel(event) === 'other') {
        this.metrics.recordEvent('other', 'ignored');
      }
    });
    LoggingUtil.log('ChatGateway', `클라이언트 연결 성공: ${client.id}`);
  }

  /**
   * 참여 중인 모든 방에 자동 join 한다.
   *
   * 연결 수락 전(미들웨어)에 실행되어 클라이언트가 connect 를 받는 시점에는 이미
   * 모든 방에 들어가 있다. 클라이언트의 `joinRoom` 은 새로 만든 방을 위해 그대로 둔다.
   */
  private async joinMyRooms(
    socket: Socket,
    memberId: number,
    token: string,
  ): Promise<boolean> {
    const roomIds = await this.fetchJoinedRoomIdsWithRetry(socket, token);
    if (this.isDraining || socket.conn.readyState !== 'open') {
      return false;
    }
    if (memberId !== undefined && memberId !== null) {
      await socket.join(`memberId=${memberId}`);
    }
    for (const roomId of roomIds) {
      await socket.join(`roomId=${roomId}`);
    }
    LoggingUtil.log(
      'ChatGateway',
      `참여 방 자동 join: clientId=${socket.id}, count=${roomIds.length}`,
    );
    return true;
  }

  private async fetchJoinedRoomIdsWithRetry(
    socket: Socket,
    token: string,
  ): Promise<number[]> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= ROOM_JOIN_MAX_ATTEMPTS; attempt++) {
      try {
        return await this.chatService.fetchJoinedRoomIds(token);
      } catch (error) {
        lastError = error;
        if (
          attempt === ROOM_JOIN_MAX_ATTEMPTS ||
          this.isNonRetryableRoomIdsError(error) ||
          this.isDraining ||
          socket.conn.readyState !== 'open'
        ) {
          throw error;
        }
        await this.delay(ROOM_JOIN_RETRY_DELAY_MS * attempt);
        if (this.isDraining || socket.conn.readyState !== 'open') {
          throw error;
        }
      }
    }
    throw lastError;
  }

  private isNonRetryableRoomIdsError(error: unknown): boolean {
    if (!axios.isAxiosError(error)) {
      return false;
    }
    const status = error.response?.status;
    return status !== undefined && status >= 400 && status < 500;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.isDraining = true;
    await this.drainConnections();
    if (this.inFlightMessages.size > 0) {
      await Promise.allSettled(this.inFlightMessages);
    }
  }

  async drainConnections(
    batchSize = DRAIN_BATCH_SIZE,
    intervalMs = DRAIN_BATCH_INTERVAL_MS,
    maxDurationMs = DRAIN_MAX_DURATION_MS,
  ): Promise<void> {
    if (!this.server) {
      return;
    }
    const sockets = Array.from(this.server.sockets.values());
    if (sockets.length === 0) {
      return;
    }
    const maxBatches =
      intervalMs > 0
        ? Math.max(1, Math.floor(maxDurationMs / intervalMs) + 1)
        : 1;
    const effectiveBatchSize = Math.max(
      batchSize,
      Math.ceil(sockets.length / maxBatches),
    );
    LoggingUtil.log(
      'ChatGateway',
      `소켓 드레인 시작: total=${sockets.length}, batchSize=${effectiveBatchSize}, intervalMs=${intervalMs}`,
    );
    for (let i = 0; i < sockets.length; i += effectiveBatchSize) {
      const batch = sockets.slice(i, i + effectiveBatchSize);
      for (const socket of batch) {
        // disconnect() 는 io server disconnect 를 보내 자동 재연결을 막으므로 전송만 끊는다.
        socket.conn.close();
      }
      if (i + effectiveBatchSize < sockets.length) {
        await this.delay(intervalMs);
      }
    }
    LoggingUtil.log('ChatGateway', '소켓 드레인 완료');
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
    const task = this.processSendMessage(message, client);
    this.inFlightMessages.add(task);
    try {
      await task;
    } finally {
      this.inFlightMessages.delete(task);
    }
  }

  private async processSendMessage(
    message: ChatMessageRequest,
    client: Socket,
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
