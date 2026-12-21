import {
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { AxiosError } from 'axios';
import * as jwt from 'jsonwebtoken';
import { Server as IoServer } from 'socket.io';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { AuthService } from '../auth/auth.service';
import { ChatNotificationService } from './chat-notification.service';
import { MessageType } from './dto/message-type.enum';
import { WsException } from '@nestjs/websockets';
import { GATEWAY_OPTIONS } from '@nestjs/websockets/constants';
import { MetricsService } from '../telemetry/metrics.service';
import { traceSocketEvent } from '../telemetry/socket-event';
import { CORS_ORIGINS } from '../common/cors.config';
import { PIPES_METADATA } from '@nestjs/common/constants';
import { PipeTransform } from '@nestjs/common';
import { ChatMessageRequest } from './dto/chat-message-request.dto';

const mockChatService = {
  sendMessage: jest.fn(),
  fetchJoinedRoomIds: jest.fn(),
};

const mockAuthService = {
  validateToken: jest.fn(),
};

const mockChatNotificationService = {
  setServer: jest.fn(),
};

describe('ChatGateway', () => {
  let gateway: ChatGateway;
  let metrics: MetricsService;

  const eventCount = async (event: string, outcome: string) =>
    (
      await metrics.registry
        .getSingleMetric('gwangsan_chat_events_total')!
        .get()
    ).values.find(
      (v) => v.labels.event === event && v.labels.outcome === outcome,
    )?.value;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChatGateway,
        {
          provide: ChatService,
          useValue: mockChatService,
        },
        {
          provide: AuthService,
          useValue: mockAuthService,
        },
        {
          provide: ChatNotificationService,
          useValue: mockChatNotificationService,
        },
        MetricsService,
      ],
    }).compile();

    gateway = module.get<ChatGateway>(ChatGateway);
    metrics = module.get(MetricsService);
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  describe('게이트웨이 옵션', () => {
    const options = () =>
      Reflect.getMetadata(GATEWAY_OPTIONS, ChatGateway) as {
        maxHttpBufferSize?: number;
        cors?: unknown;
      };

    it('HTTP 와 같은 허용 출처 목록만 받는다', () => {
      expect(options().cors).toEqual({ origin: CORS_ORIGINS });
    });

    it('메시지 본문에서 정의되지 않은 필드를 버린다', async () => {
      const [pipe] = Reflect.getMetadata(PIPES_METADATA, ChatGateway) as [
        PipeTransform,
      ];
      const result = (await pipe.transform(
        {
          roomId: 1,
          content: 'hi',
          messageType: MessageType.TEXT,
          extra: 'x',
        },
        { type: 'body', metatype: ChatMessageRequest },
      )) as Record<string, unknown>;

      expect(result).toBeInstanceOf(ChatMessageRequest);
      expect(result.extra).toBeUndefined();
    });

    it('수신 패킷 크기 상한을 기본값(1MB)보다 낮게 둔다', () => {
      expect(options().maxHttpBufferSize).toBeGreaterThan(0);
      expect(options().maxHttpBufferSize).toBeLessThanOrEqual(64 * 1024);
    });
  });

  describe('handleLeaveRoom', () => {
    // 연결 시 자동 join 한 방에서 내보내면 목록 화면에서 실시간 갱신이 끊긴다.
    it('방에서 내보내지 않는다', () => {
      const client = {
        id: 'socket-1',
        data: { memberId: 9, nickname: '테스터', token: 'Bearer t' },
        leave: jest.fn(),
        join: jest.fn(),
      };

      gateway.handleLeaveRoom(16550, client as never);

      expect(client.leave).not.toHaveBeenCalled();
    });

    it('유효하지 않은 roomId 는 거부한다', () => {
      const client = {
        id: 'socket-1',
        data: { memberId: 9, nickname: '테스터', token: 'Bearer t' },
        leave: jest.fn(),
      };

      expect(() => gateway.handleLeaveRoom(0, client as never)).toThrow();
      expect(client.leave).not.toHaveBeenCalled();
    });
  });

  describe('afterInit 미들웨어 (연결 전 방 자동 join)', () => {
    type Middleware = (socket: never, next: (err?: Error) => void) => void;

    const initMiddleware = (): Middleware => {
      let registered!: Middleware;
      const server = {
        sockets: new Map(),
        use: jest.fn((fn: Middleware) => {
          registered = fn;
        }),
      };
      gateway.afterInit(server as never);
      return registered;
    };

    const makeHandshakeSocket = (token = 'Bearer t') => {
      const conn = {
        readyState: 'open',
        close: jest.fn(() => {
          conn.readyState = 'closed';
        }),
      };
      return {
        id: 'socket-1',
        handshake: { auth: { token } },
        data: {} as Record<string, unknown>,
        conn,
        join: jest.fn().mockResolvedValue(undefined),
      };
    };

    const runMiddleware = (middleware: Middleware, socket: unknown) =>
      new Promise<Error | undefined>((resolve) => {
        middleware(socket as never, (err?: Error) => resolve(err));
      });

    beforeEach(() => {
      mockAuthService.validateToken.mockResolvedValue({
        memberId: 9,
        nickname: '테스터',
      });
    });

    it('connect(next) 이전에 참여 중인 모든 방에 join 을 마친다', async () => {
      const middleware = initMiddleware();
      const order: string[] = [];
      mockChatService.fetchJoinedRoomIds.mockResolvedValue([3, 7]);
      const socket = makeHandshakeSocket();
      socket.join.mockImplementation((room: string) => {
        order.push(`join:${room}`);
        return Promise.resolve();
      });

      const err = await new Promise<Error | undefined>((resolve) => {
        middleware(socket as never, (nextErr?: Error) => {
          order.push('next');
          resolve(nextErr);
        });
      });

      expect(err).toBeUndefined();
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledWith(
        'Bearer t',
        expect.any(Number),
      );
      const passedTimeout = (
        mockChatService.fetchJoinedRoomIds.mock.calls as [string, number][]
      )[0][1];
      expect(passedTimeout).toBeLessThanOrEqual(3_500);
      expect(passedTimeout).toBeGreaterThanOrEqual(1_000);
      expect(order).toEqual([
        'join:memberId=9',
        'join:roomId=3',
        'join:roomId=7',
        'next',
      ]);
      expect(socket.conn.close).not.toHaveBeenCalled();
      expect(await eventCount('connect', 'success')).toBe(1);
    });

    it('방 ID 조회가 일시 실패하면 재시도해 성공시킨다', async () => {
      const middleware = initMiddleware();
      mockChatService.fetchJoinedRoomIds
        .mockRejectedValueOnce(new Error('temporary 503'))
        .mockRejectedValueOnce(new Error('temporary timeout'))
        .mockResolvedValueOnce([11]);
      const socket = makeHandshakeSocket();

      const err = await runMiddleware(middleware, socket);

      expect(err).toBeUndefined();
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(3);
      expect(socket.join).toHaveBeenCalledWith('roomId=11');
      expect(socket.conn.close).not.toHaveBeenCalled();
      expect(await eventCount('connect', 'success')).toBe(1);
    });

    it('5xx·네트워크 오류가 재시도 끝에도 실패하면 next(err) 대신 전송을 끊어 자동 재연결하게 한다', async () => {
      const middleware = initMiddleware();
      const err503 = new AxiosError(
        'Service Unavailable',
        'ERR_BAD_RESPONSE',
        undefined,
        undefined,
        {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {},
          config: {} as never,
          data: {},
        },
      );
      mockChatService.fetchJoinedRoomIds.mockRejectedValue(err503);
      const socket = makeHandshakeSocket();

      const err = await runMiddleware(middleware, socket);

      expect(err).toBeUndefined();
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(3);
      expect(socket.join).not.toHaveBeenCalled();
      expect(socket.conn.close).toHaveBeenCalledTimes(1);
      expect(await eventCount('connect', 'error')).toBe(1);
    });

    it.each([401, 404])(
      '4xx(%s) 오류는 재시도하지 않고 next(err) 로 거부한다',
      async (status) => {
        const middleware = initMiddleware();
        const err4xx = new AxiosError(
          `HTTP ${status}`,
          'ERR_BAD_REQUEST',
          undefined,
          undefined,
          {
            status,
            statusText: 'Client Error',
            headers: {},
            config: {} as never,
            data: {},
          },
        );
        mockChatService.fetchJoinedRoomIds.mockRejectedValue(err4xx);
        const socket = makeHandshakeSocket();

        const err = await runMiddleware(middleware, socket);

        expect(err).toBe(err4xx);
        expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(1);
        expect(socket.conn.close).not.toHaveBeenCalled();
        expect(await eventCount('connect', 'error')).toBe(1);
      },
    );

    it('조회 도중 연결이 끊기면 방에 join 하지 않는다', async () => {
      const middleware = initMiddleware();
      const socket = makeHandshakeSocket();
      mockChatService.fetchJoinedRoomIds.mockImplementation(() => {
        socket.conn.readyState = 'closed';
        return Promise.resolve([3]);
      });

      const err = await runMiddleware(middleware, socket);

      expect(err).toBeUndefined();
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('토큰이 없거나 UnauthorizedException 이면 next(err) 로 연결을 거부한다', async () => {
      const middleware = initMiddleware();

      const noTokenErr = await runMiddleware(
        middleware,
        makeHandshakeSocket(''),
      );
      expect(noTokenErr).toBeInstanceOf(Error);

      mockAuthService.validateToken.mockRejectedValueOnce(
        new UnauthorizedException('유효하지 않은 토큰입니다.'),
      );
      const socket = makeHandshakeSocket('bad');
      const invalidErr = await runMiddleware(middleware, socket);
      expect(invalidErr).toBeInstanceOf(UnauthorizedException);
      expect(invalidErr?.message).toBe('유효하지 않은 토큰입니다.');
      expect(socket.conn.close).not.toHaveBeenCalled();
    });

    it.each([
      new InternalServerErrorException('서버 내부 오류가 발생했습니다.'),
      new Error('redis connection closed'),
    ])(
      'validateToken 일시 오류(%p)는 next(err) 대신 전송을 끊어 자동 재연결하게 한다',
      async (transientError) => {
        const middleware = initMiddleware();
        mockAuthService.validateToken.mockRejectedValueOnce(transientError);
        const socket = makeHandshakeSocket('Bearer valid');

        const err = await runMiddleware(middleware, socket);

        expect(err).toBeUndefined();
        expect(socket.conn.close).toHaveBeenCalledTimes(1);
        expect(mockChatService.fetchJoinedRoomIds).not.toHaveBeenCalled();
      },
    );

    it('종료(드레인) 중 들어온 새 연결은 전송을 끊어 막는다', async () => {
      const middleware = initMiddleware();
      await gateway.beforeApplicationShutdown();
      const socket = makeHandshakeSocket();

      const err = await runMiddleware(middleware, socket);

      expect(err).toBeUndefined();
      expect(socket.conn.close).toHaveBeenCalledTimes(1);
      expect(mockAuthService.validateToken).not.toHaveBeenCalled();
      expect(mockChatService.fetchJoinedRoomIds).not.toHaveBeenCalled();
    });

    it('남은 미들웨어 시간 예산이 1회 시도 최소치에 모자라면 추가 재시도 없이 중단한다', async () => {
      const middleware = initMiddleware();
      let now = 10_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        mockChatService.fetchJoinedRoomIds.mockImplementation(() => {
          // 각 시도가 3.5초 타임아웃으로 끝났다고 가정 -> 2회(7초) + 대기 후 남은 예산 < 1초
          now += 3_500;
          return Promise.reject(new Error('timeout'));
        });
        const socket = makeHandshakeSocket();

        const err = await runMiddleware(middleware, socket);

        expect(err).toBeUndefined();
        expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(2);
        expect(socket.conn.close).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('연속 일시 실패로 서킷이 열리면 냉각 동안 Spring 호출 없이 바로 연결을 끊고, 냉각 후 1건 시험 성공 시 닫는다', async () => {
      const middleware = initMiddleware();
      let now = 100_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        mockChatService.fetchJoinedRoomIds.mockRejectedValue(
          new Error('spring 503'),
        );

        // 첫 연결 3회 실패 + 두 번째 연결 2회 실패 = 연속 5회 실패로 서킷 오픈
        await runMiddleware(middleware, makeHandshakeSocket());
        await runMiddleware(middleware, makeHandshakeSocket());
        expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(5);

        // 냉각(1초) 중 들어온 연결은 Spring 을 부르지 않고 바로 전송 종료
        const blockedSocket = makeHandshakeSocket();
        const blockedErr = await runMiddleware(middleware, blockedSocket);
        expect(blockedErr).toBeUndefined();
        expect(blockedSocket.conn.close).toHaveBeenCalledTimes(1);
        expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(5);

        // 냉각 만료 후 시험 호출 1건 성공 -> 서킷 닫힘
        now += 1_000;
        mockChatService.fetchJoinedRoomIds.mockResolvedValue([7]);
        const probeSocket = makeHandshakeSocket();
        const probeErr = await runMiddleware(middleware, probeSocket);
        expect(probeErr).toBeUndefined();
        expect(probeSocket.conn.close).not.toHaveBeenCalled();
        expect(probeSocket.join).toHaveBeenCalledWith('roomId=7');
        expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(6);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  describe('handleConnection / handleDisconnect / handleJoinRoom', () => {
    it('처리기가 없는 이벤트는 other/ignored 로만 집계한다', async () => {
      const client = {
        id: 'socket-1',
        onAny: jest.fn(),
      };

      gateway.handleConnection(client as never);
      const listener = (client.onAny.mock.calls as unknown[][])[0][0] as (
        e: string,
      ) => void;
      listener('room:12345');
      listener('sendMessage');

      expect(await eventCount('other', 'ignored')).toBe(1);
    });

    describe('토큰 만료 시 연결 종료', () => {
      const makeClient = (expiresInSeconds: number) => {
        const token = jwt.sign({ sub: '1' }, 'secret', {
          expiresIn: expiresInSeconds,
        });
        return {
          id: 'socket-exp',
          data: { memberId: 9, nickname: '테스터', token: `Bearer ${token}` },
          onAny: jest.fn(),
          conn: { close: jest.fn() },
        };
      };

      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('토큰 exp 가 지나면 전송을 끊는다', () => {
        const client = makeClient(60);

        gateway.handleConnection(client as never);
        jest.advanceTimersByTime(58_000);
        expect(client.conn.close).not.toHaveBeenCalled();
        jest.advanceTimersByTime(3_000);
        expect(client.conn.close).toHaveBeenCalledTimes(1);
      });

      it('만료 전에 연결이 끊기면 타이머를 정리한다', () => {
        const client = makeClient(60);

        gateway.handleConnection(client as never);
        gateway.handleDisconnect(client as never);
        jest.advanceTimersByTime(120_000);

        expect(client.conn.close).not.toHaveBeenCalled();
      });
    });

    it('연결 해제를 집계한다', async () => {
      gateway.handleDisconnect({ id: 'socket-1' } as never);
      expect(await eventCount('disconnect', 'success')).toBe(1);
    });

    it('joinRoom 은 이미 입장한 방이면 Spring 검증을 생략하고, 새 방만 검증해 입장시킨다', async () => {
      mockChatService.fetchJoinedRoomIds.mockResolvedValue([10, 20, 30]);
      const client = {
        id: 'socket-1',
        data: { memberId: 9, nickname: '테스터', token: 'Bearer t' },
        rooms: new Set(['socket-1', 'roomId=20']),
        join: jest.fn().mockResolvedValue(undefined),
      };

      // 미들웨어가 이미 넣어둔 방(roomId=20) -> Spring 호출 없이 통과
      await gateway.handleJoinRoom(20, client as never);
      expect(mockChatService.fetchJoinedRoomIds).not.toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();

      // 미들웨어 이후 새로 만든 방(roomId=30) -> Spring 검증 후 입장
      await gateway.handleJoinRoom(30, client as never);
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(1);
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledWith(
        'Bearer t',
      );
      expect(client.join).toHaveBeenCalledWith('roomId=30');

      // 참여하지 않은 방(roomId=99) -> 거부
      await expect(gateway.handleJoinRoom(99, client as never)).rejects.toThrow(
        WsException,
      );
    });
  });

  describe('종료 처리 (beforeApplicationShutdown)', () => {
    it('기존 연결을 한 번에 전송만 끊는다(disconnect 미호출)', async () => {
      const sockets = new Map<string, unknown>();
      for (let i = 0; i < 5; i++) {
        sockets.set(`s-${i}`, {
          id: `s-${i}`,
          disconnect: jest.fn(),
          conn: {
            close: jest.fn(),
          },
        });
      }
      gateway.server = { sockets } as never;

      await gateway.beforeApplicationShutdown();

      for (const socket of sockets.values() as Iterable<{
        disconnect: jest.Mock;
        conn: { close: jest.Mock };
      }>) {
        expect(socket.conn.close).toHaveBeenCalledTimes(1);
        expect(socket.disconnect).not.toHaveBeenCalled();
      }
    });

    it('진행 중인 sendMessage 가 끝날 때까지 beforeApplicationShutdown 이 기다린다', async () => {
      let resolveSend!: () => void;
      mockChatService.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSend = () =>
              resolve({
                response: {
                  roomId: 42,
                  content: '안녕',
                  messageType: MessageType.TEXT,
                  createdAt: new Date(),
                },
                duplicate: false,
              });
          }),
      );
      gateway.server = {
        sockets: new Map(),
        in: jest.fn().mockReturnValue({ emit: jest.fn() }),
      } as never;
      const client = {
        id: 'socket-1',
        data: { memberId: 9, nickname: '테스터', token: 'Bearer t' },
        emit: jest.fn(),
        to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      };

      const sendPromise = gateway.handleMessage(
        { roomId: 42, content: '안녕', messageType: MessageType.TEXT } as never,
        client as never,
      );
      let shutdownDone = false;
      const shutdownPromise = gateway.beforeApplicationShutdown().then(() => {
        shutdownDone = true;
      });

      await new Promise((r) => setTimeout(r, 20));
      expect(shutdownDone).toBe(false);

      resolveSend();
      await Promise.all([sendPromise, shutdownPromise]);
      expect(shutdownDone).toBe(true);
    });
  });

  describe('Socket.IO 실제 핸드셰이크 및 자동 재연결 검증', () => {
    let httpServer: ReturnType<typeof createServer>;
    let ioServer: IoServer;
    let port: number;
    const clients: ClientSocket[] = [];

    beforeEach(async () => {
      mockAuthService.validateToken.mockResolvedValue({
        memberId: 9,
        nickname: '테스터',
      });
      httpServer = createServer();
      ioServer = new IoServer(httpServer, { cors: { origin: '*' } });
      const nsp = ioServer.of('/api/chat');
      gateway.afterInit(nsp);
      nsp.on('connection', (socket) => gateway.handleConnection(socket));
      await new Promise<void>((resolve) =>
        httpServer.listen(0, '127.0.0.1', resolve),
      );
      port = (httpServer.address() as AddressInfo).port;
    });

    afterEach(async () => {
      for (const c of clients) c.disconnect();
      clients.length = 0;
      await new Promise<void>(
        (resolve) => void ioServer.close(() => resolve()),
      );
    });

    it('connect 이벤트 시점에 이미 방에 들어가 있어 직후 브로드캐스트를 놓치지 않는다', async () => {
      mockChatService.fetchJoinedRoomIds.mockResolvedValue([42]);

      const received = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        const client = ioClient(`http://127.0.0.1:${port}/api/chat`, {
          auth: { token: 'Bearer ok' },
          transports: ['websocket'],
          reconnection: false,
        });
        clients.push(client);
        client.on('receiveMessage', (payload: { content: string }) => {
          clearTimeout(timer);
          resolve(payload.content);
        });
        client.on('connect', () => {
          ioServer
            .of('/api/chat')
            .to('roomId=42')
            .emit('receiveMessage', { content: 'connect 직후 메시지' });
        });
        client.on('connect_error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      expect(received).toBe('connect 직후 메시지');
    });

    it('이미 자동 입장한 방의 joinRoom 은 Spring 을 다시 부르지 않고, 새 방만 검증한다', async () => {
      mockChatService.fetchJoinedRoomIds
        .mockResolvedValueOnce([42])
        .mockResolvedValueOnce([42, 99]);

      const nsp = ioServer.of('/api/chat');
      nsp.on('connection', (serverSocket) => {
        serverSocket.on('joinRoom', (roomId: number, ack?: () => void) => {
          void gateway.handleJoinRoom(roomId, serverSocket).then(() => ack?.());
        });
      });

      const client = ioClient(`http://127.0.0.1:${port}/api/chat`, {
        auth: { token: 'Bearer ok' },
        transports: ['websocket'],
        reconnection: false,
      });
      clients.push(client);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        client.on('connect', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(1);

      // 이미 미들웨어에서 들어간 방 42 -> Spring 호출 수 1회 유지
      await new Promise<void>((resolve) =>
        client.emit('joinRoom', 42, resolve),
      );
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(1);

      // 새로 만든 방 99 -> Spring 검증 1회 추가 (총 2회)
      await new Promise<void>((resolve) =>
        client.emit('joinRoom', 99, resolve),
      );
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(2);
    });

    it('방 ID 조회가 모두 실패해 전송이 끊기면 클라이언트가 자동으로 재연결한다', async () => {
      // 첫 연결 시도(3회 재시도)는 모두 실패, 다음 자동 재연결 시도에서 성공
      mockChatService.fetchJoinedRoomIds
        .mockRejectedValueOnce(new Error('down 1'))
        .mockRejectedValueOnce(new Error('down 2'))
        .mockRejectedValueOnce(new Error('down 3'))
        .mockResolvedValue([42]);

      let connectErrors = 0;
      const connected = await new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('reconnect timeout')),
          5000,
        );
        const client = ioClient(`http://127.0.0.1:${port}/api/chat`, {
          auth: { token: 'Bearer ok' },
          transports: ['websocket'],
          reconnection: true,
          reconnectionDelay: 50,
          reconnectionDelayMax: 100,
        });
        clients.push(client);
        client.on('connect_error', () => {
          connectErrors += 1;
        });
        client.on('connect', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });

      expect(connected).toBe(true);
      expect(connectErrors).toBe(0);
      expect(
        mockChatService.fetchJoinedRoomIds.mock.calls.length,
      ).toBeGreaterThanOrEqual(4);
    });

    it('방 ID 조회가 4xx 로 실패하면 connect_error 로 거부되고 자동 재연결하지 않는다', async () => {
      const err404 = new AxiosError(
        'Not Found',
        'ERR_BAD_REQUEST',
        undefined,
        undefined,
        {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          config: {} as never,
          data: {},
        },
      );
      mockChatService.fetchJoinedRoomIds.mockRejectedValue(err404);

      const client = ioClient(`http://127.0.0.1:${port}/api/chat`, {
        auth: { token: 'Bearer ok' },
        transports: ['websocket'],
        reconnection: true,
        reconnectionDelay: 50,
        reconnectionDelayMax: 100,
      });
      clients.push(client);

      let connectErrors = 0;
      const firstError = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        client.on('connect_error', () => {
          connectErrors += 1;
          clearTimeout(timer);
          resolve();
        });
      });

      await firstError;
      // 자동 재연결이 켜져 있어도 미들웨어 거부(CONNECT_ERROR) 후에는 재시도하지 않는다.
      await new Promise((r) => setTimeout(r, 250));
      expect(connectErrors).toBe(1);
      expect(mockChatService.fetchJoinedRoomIds).toHaveBeenCalledTimes(1);
      expect(client.connected).toBe(false);
    });
  });

  describe('handleMessage', () => {
    const makeClient = () => ({
      id: 'socket-1',
      data: { memberId: 9, nickname: '테스터', token: 'Bearer t' },
      emit: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    });

    const makeServer = () => ({
      in: jest.fn().mockReturnValue({ emit: jest.fn() }),
    });

    const message = {
      roomId: 42,
      content: '안녕',
      messageType: MessageType.TEXT,
      imageIds: undefined,
    };

    it('차단 관계면 브로드캐스트하지 않고 발신자에게만 error 를 보낸다', async () => {
      mockChatService.sendMessage.mockRejectedValue(
        new WsException('차단한 사용자입니다.'),
      );
      const client = makeClient();
      const server = makeServer();
      gateway.server = server as never;

      await gateway.handleMessage(message as never, client as never);

      expect(client.to).not.toHaveBeenCalled();
      expect(server.in).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledTimes(1);
      expect(client.emit).toHaveBeenCalledWith('error', {
        message: '차단한 사용자입니다.',
      });
    });

    it('발신자에게 error 로 알린 실패도 이벤트 결과에 반영한다', async () => {
      mockChatService.sendMessage.mockRejectedValue(new Error('redis down'));
      gateway.server = makeServer() as never;

      await traceSocketEvent(metrics, 'sendMessage', () =>
        gateway.handleMessage(message as never, makeClient() as never),
      );

      expect(await eventCount('sendMessage', 'error')).toBe(1);
      expect(await eventCount('sendMessage', 'success')).toBe(0);
    });

    it('정상 전송이면 토큰을 넘기고 방에 브로드캐스트한다', async () => {
      mockChatService.sendMessage.mockResolvedValue({
        response: {
          roomId: 42,
          content: '안녕',
          messageType: MessageType.TEXT,
          createdAt: new Date(),
        },
        duplicate: false,
      });
      const client = makeClient();
      const server = makeServer();
      gateway.server = server as never;

      await gateway.handleMessage(message as never, client as never);

      expect(mockChatService.sendMessage).toHaveBeenCalledWith(
        message,
        9,
        '테스터',
        'Bearer t',
      );
      expect(client.to).toHaveBeenCalledWith('roomId=42');
      expect(server.in).toHaveBeenCalledWith('roomId=42');
    });

    it('재전송이면 보낸 본인에게만 echo 하고 방에는 다시 보내지 않는다', async () => {
      const response = { messageId: '1', roomId: 42, clientMessageId: 't-1' };
      mockChatService.sendMessage.mockResolvedValue({
        response,
        duplicate: true,
      });
      const client = makeClient();
      const server = makeServer();
      gateway.server = server as never;

      await gateway.handleMessage(message as never, client as never);

      expect(client.emit).toHaveBeenCalledWith('receiveMessage', {
        ...response,
        isMine: true,
      });
      expect(client.to).not.toHaveBeenCalled();
      expect(server.in).not.toHaveBeenCalled();
    });
  });
});
