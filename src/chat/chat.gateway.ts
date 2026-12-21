import {
  BeforeApplicationShutdown,
  UnauthorizedException,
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
import * as jwt from 'jsonwebtoken';
import { Namespace, Socket } from 'socket.io';
import { ChatService } from './chat.service';
import { AuthService } from '../auth/auth.service';
import { ChatMessageRequest } from './dto/chat-message-request.dto';
import { MessageType } from './dto/message-type.enum';
import { LoggingUtil } from '../common/logging.util';
import { ChatNotificationService } from './chat-notification.service';
import { MetricsService } from '../telemetry/metrics.service';
import { CORS_ORIGINS } from '../common/cors.config';
import {
  markSocketEventFailed,
  SocketEventInterceptor,
  toEventLabel,
  traceSocketEvent,
} from '../telemetry/socket-event';
import {
  CircuitOpenError,
  RoomIdsCircuitBreaker,
} from './room-ids-circuit-breaker';

// 앱 connect 타임아웃(15초)보다 짧게 미들웨어 전체 예산을 제한해 클라이언트가 먼저 포기하지 않게 한다.
const ROOM_JOIN_BUDGET_MS = 8_000;
const ROOM_JOIN_ATTEMPT_TIMEOUT_MS = 3_500;
const ROOM_JOIN_MIN_ATTEMPT_MS = 1_000;
const ROOM_JOIN_MAX_ATTEMPTS = 3;
const ROOM_JOIN_RETRY_DELAY_MS = 200;
// setTimeout 이 받는 최대 지연. 넘기면 바로 실행된다.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface ClientData {
  memberId: number;
  nickname: string;
  token: string;
}

@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
@UseInterceptors(SocketEventInterceptor)
// 메시지 본문 4000자(이스케이프돼도 약 24KB)와 이미지 ID 10개를 담고도 남는 크기. 기본값 1MB 는 너무 크다.
@WebSocketGateway({
  cors: { origin: CORS_ORIGINS },
  namespace: '/api/chat',
  maxHttpBufferSize: 64 * 1024,
})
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
  private readonly roomIdsCircuitBreaker = new RoomIdsCircuitBreaker();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();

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

    const deadline = Date.now() + ROOM_JOIN_BUDGET_MS;
    const token = String(socket.handshake.auth.token ?? '');
    if (!token) {
      next(new Error('토큰을 찾을 수 없습니다'));
      return;
    }

    let memberInfo: { memberId: number; nickname: string };
    try {
      memberInfo = await this.authService.validateToken(token);
    } catch (error: unknown) {
      if (error instanceof UnauthorizedException) {
        next(error);
        return;
      }
      LoggingUtil.error(
        'ChatGateway',
        `토큰 검증 중 일시 오류: clientId=${socket.id}`,
        error,
      );
      // 5xx·타임아웃·Redis 오류는 socket.io v4가 next(err) 시 자동 재연결하지 않으므로 연결을 끊어 백오프 재연결을 유도한다.
      socket.conn.close();
      next();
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
        this.joinMyRooms(socket, memberInfo.memberId, token, deadline),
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
      if (this.isClientError(error)) {
        // 4xx는 같은 토큰으로 재시도해도 실패하므로 next(err)로 거부해 무한 재연결을 막는다.
        next(error instanceof Error ? error : new Error('참여 방 조회 실패'));
        return;
      }
      // 5xx·타임아웃·네트워크 오류 및 서킷 오픈은 socket.io v4가 next(err) 시 자동 재연결하지 않으므로 연결을 끊어 백오프 재연결을 유도한다.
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
    this.scheduleTokenExpiry(client);
    LoggingUtil.log('ChatGateway', `클라이언트 연결 성공: ${client.id}`);
  }

  /**
   * 인증은 핸드셰이크 때 한 번만 하므로, 토큰이 만료되면 전송을 끊는다.
   * 앱은 자동 재연결하면서 새 토큰으로 다시 인증한다.
   */
  private scheduleTokenExpiry(client: Socket): void {
    const token = (client.data as ClientData | undefined)?.token;
    if (!token) {
      return;
    }
    const decoded = jwt.decode(token.replace(/^Bearer\s+/i, ''));
    const exp =
      decoded && typeof decoded === 'object' ? decoded.exp : undefined;
    if (typeof exp !== 'number') {
      return;
    }
    const delay = Math.min(
      Math.max(exp * 1000 - Date.now(), 0),
      MAX_TIMER_DELAY_MS,
    );
    const timer = setTimeout(() => {
      this.expiryTimers.delete(client.id);
      LoggingUtil.log('ChatGateway', `토큰 만료로 연결 종료: ${client.id}`);
      client.conn.close();
    }, delay);
    timer.unref();
    this.expiryTimers.set(client.id, timer);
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
    deadline: number,
  ): Promise<boolean> {
    const roomIds = await this.fetchJoinedRoomIdsWithRetry(
      socket,
      token,
      deadline,
    );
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
    deadline: number,
  ): Promise<number[]> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= ROOM_JOIN_MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < ROOM_JOIN_MIN_ATTEMPT_MS) {
        throw lastError instanceof Error
          ? lastError
          : new Error('방 ID 조회 시간 예산 초과');
      }
      const generation = this.roomIdsCircuitBreaker.tryAcquire();
      if (generation === null) {
        throw new CircuitOpenError();
      }
      const timeoutMs = Math.min(ROOM_JOIN_ATTEMPT_TIMEOUT_MS, remaining);
      try {
        const roomIds = await this.chatService.fetchJoinedRoomIds(
          token,
          timeoutMs,
        );
        this.roomIdsCircuitBreaker.onSuccess(generation);
        return roomIds;
      } catch (error) {
        lastError = error;
        if (this.isClientError(error)) {
          this.roomIdsCircuitBreaker.onClientError(generation);
          throw error;
        }
        this.roomIdsCircuitBreaker.onTransientFailure(generation);
        if (
          attempt === ROOM_JOIN_MAX_ATTEMPTS ||
          this.roomIdsCircuitBreaker.isOpen() ||
          this.isDraining ||
          socket.conn.readyState !== 'open'
        ) {
          throw error;
        }
        const retryDelay = ROOM_JOIN_RETRY_DELAY_MS * attempt;
        if (deadline - Date.now() - retryDelay < ROOM_JOIN_MIN_ATTEMPT_MS) {
          throw error;
        }
        await this.delay(retryDelay);
        if (this.isDraining || socket.conn.readyState !== 'open') {
          throw error;
        }
      }
    }
    throw lastError;
  }

  private isClientError(error: unknown): boolean {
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
    this.closeAllConnections();
    if (this.inFlightMessages.size > 0) {
      await Promise.allSettled(this.inFlightMessages);
    }
  }

  private closeAllConnections(): void {
    if (!this.server) {
      return;
    }
    const sockets = Array.from(this.server.sockets.values());
    if (sockets.length === 0) {
      return;
    }
    // 단일 인스턴스 stop → start 배포라 나눠 끊으면 공백만 늘어나므로 한 번에 끊고, 재연결 몰림은 경량 방 ID API와 클라이언트 백오프 무작위화로 감당한다.
    LoggingUtil.log('ChatGateway', `소켓 일괄 종료: total=${sockets.length}`);
    for (const socket of sockets) {
      // disconnect() 는 io server disconnect 를 보내 자동 재연결을 막으므로 전송만 끊는다.
      socket.conn.close();
    }
  }

  handleDisconnect(client: Socket) {
    clearTimeout(this.expiryTimers.get(client.id));
    this.expiryTimers.delete(client.id);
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
    const roomKey = `roomId=${id}`;
    // 미들웨어에서 이미 참여 확인 후 입장시킨 방이면 중복 Spring 검증을 생략한다.
    if (client.rooms?.has(roomKey)) {
      return;
    }
    const { token } = client.data as ClientData;
    const roomIds = await this.chatService.fetchJoinedRoomIds(token);
    if (!roomIds.includes(id)) {
      throw new WsException('참여 중인 채팅방이 아닙니다');
    }
    await client.join(roomKey);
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
