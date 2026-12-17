import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { io, Socket } from 'socket.io-client';
import * as jwt from 'jsonwebtoken';
import Redis from 'ioredis';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import * as request from 'supertest';
import * as http from 'http';
import { AddressInfo } from 'net';
import { SpanKind } from '@opentelemetry/api';
import { AppModule } from '../src/app.module';
import { authCacheKey } from '../src/auth/auth.service';
import { chatStreamKey } from '../src/redis/redis-stream.publisher';
import { MetricsService } from '../src/telemetry/metrics.service';
import { installInMemoryTracing } from '../src/telemetry/in-memory-tracing.helper-spec';

const JWT_SECRET = 'test-secret';
const INTERNAL_API_SECRET = 'internal-test-secret';

describe('Chat Stream E2E', () => {
  let app: INestApplication;
  let redis: Redis;
  let redisContainer: StartedTestContainer;
  let springStub: http.Server;
  let sendableStatus = 200;
  let imageResponse: unknown;
  let requestedImageIds: string[] = [];
  let sendableAuthorization: string | undefined;
  let tracing: ReturnType<typeof installInMemoryTracing>;

  beforeAll(async () => {
    jest.setTimeout(60000);

    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .start();

    const redisHost = redisContainer.getHost();
    const redisPort = redisContainer.getMappedPort(6379);

    // 소켓 전송 경로가 스프링의 차단 검증을 거치므로 최소 스텁을 띄운다.
    springStub = http.createServer((req, res) => {
      res.setHeader('Connection', 'close');
      const url = req.url ?? '';
      if (url.startsWith('/api/chat/rooms')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([77, 88, 99].map((roomId) => ({ roomId }))));
        return;
      }
      if (/^\/api\/chat\/room\/\d+\/sendable/.test(url)) {
        requestedImageIds = new URL(
          url,
          'http://localhost',
        ).searchParams.getAll('imageIds');
        sendableAuthorization = req.headers.authorization;
        res.writeHead(sendableStatus, { 'Content-Type': 'application/json' });
        res.end(
          requestedImageIds.length ? JSON.stringify(imageResponse) : undefined,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => springStub.listen(0, resolve));
    const springPort = (springStub.address() as AddressInfo).port;

    process.env.JWT_ACCESS_SECRET = JWT_SECRET;
    process.env.SPRING_SERVER_URL = `http://localhost:${springPort}`;
    process.env.INTERNAL_API_SECRET = INTERNAL_API_SECRET;
    process.env.REDIS_HOST = redisHost;
    process.env.REDIS_PORT = String(redisPort);
    // 내부 메트릭 리스너는 임의 포트로 띄워 다른 테스트/프로세스와 충돌하지 않게 한다.
    process.env.METRICS_PORT = '0';
    // 사전 로드 대신 메모리 트레이서로 수동 span(소켓 이벤트, 스트림 발행)의 연결을 검증한다.
    tracing = installInMemoryTracing();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.listen(0);

    redis = new Redis({ host: redisHost, port: redisPort });
  }, 60000);

  afterAll(async () => {
    await redis?.quit();
    await app?.close();
    await new Promise<void>((resolve) => springStub?.close(() => resolve()));
    await redisContainer?.stop();
    tracing?.uninstall();
  });

  function makeToken(sub: string): string {
    return jwt.sign({ sub }, JWT_SECRET, { expiresIn: '1h' });
  }

  /** 캐시를 채운 토큰을 돌려준다(캐시 키는 토큰 기준). */
  async function seedAuthCache(
    sub: string,
    memberId: number,
    nickname: string,
  ): Promise<string> {
    const token = makeToken(sub);
    await redis.set(
      authCacheKey(token),
      JSON.stringify({ memberId, nickname }),
      'EX',
      3600,
    );
    return token;
  }

  function getPort(): number {
    const server = app.getHttpServer() as import('net').Server;
    const addr = server.address();
    return typeof addr === 'string' || addr === null ? 0 : addr.port;
  }

  function connect(port: number, token: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = io(`http://localhost:${port}/api/chat`, {
        auth: { token },
        transports: ['websocket'],
      });
      const timer = setTimeout(
        () => reject(new Error('connect timeout')),
        5000,
      );
      socket.on('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.on('connect_error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  describe('sendMessage', () => {
    const roomId = 99;
    const memberId = 1;
    const nickname = 'tester';
    const phoneNumber = 'test-phone-001';
    const streamKey = chatStreamKey(roomId);
    let socket: Socket;
    let token: string;

    beforeAll(async () => {
      token = await seedAuthCache(phoneNumber, memberId, nickname);
      socket = await connect(getPort(), token);
      socket.emit('joinRoom', roomId);
      await new Promise((r) => setTimeout(r, 100));
    });

    afterAll(async () => {
      socket.disconnect();
      await redis.del(streamKey);
      await redis.del(authCacheKey(token));
    });

    it('receiveMessage 이벤트를 발신자에게 보낸다', async () => {
      const received = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('receiveMessage timeout')),
            5000,
          );
          socket.on('receiveMessage', (data: Record<string, unknown>) => {
            clearTimeout(timer);
            resolve(data);
          });
          socket.emit('sendMessage', {
            roomId,
            content: '안녕하세요',
            imageIds: [],
            messageType: 'TEXT',
          });
        },
      );

      expect(received.roomId).toBe(roomId);
      expect(received.content).toBe('안녕하세요');
      expect(received.senderId).toBe(memberId);
      expect(received.senderNickname).toBe(nickname);
      expect(received.isMine).toBe(true);
      expect(received.images).toBeNull();
    });

    it('차단 관계면 error 를 보내고 스트림에 발행하지 않는다', async () => {
      const before = await redis.xlen(streamKey);
      sendableStatus = 403;

      const error = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('error timeout')),
            5000,
          );
          socket.once('error', (data: Record<string, unknown>) => {
            clearTimeout(timer);
            resolve(data);
          });
          socket.emit('sendMessage', {
            roomId,
            content: '차단됐어야 한다',
            imageIds: [],
            messageType: 'TEXT',
          });
        },
      );
      sendableStatus = 200;

      expect(error.message).toBe('차단한 사용자입니다.');
      expect(await redis.xlen(streamKey)).toBe(before);
    });

    it('Redis Stream에 메시지를 발행한다', async () => {
      const entries = await redis.xrevrange(streamKey, '+', '-', 'COUNT', 1);
      expect(entries.length).toBeGreaterThan(0);

      const fields: Record<string, string> = {};
      const raw = entries[0][1];
      for (let i = 0; i < raw.length; i += 2) {
        fields[raw[i]] = raw[i + 1];
      }

      expect(fields.roomId).toBe(String(roomId));
      expect(fields.senderId).toBe(String(memberId));
      expect(fields.content).toBe('안녕하세요');
      expect(fields.messageType).toBe('TEXT');
      expect(await redis.exists(`chat:room:${roomId}:messages`)).toBe(0);
    });

    it('기존 필드는 그대로 두고 traceparent 를 선택 필드로 덧붙인다', async () => {
      const entries = await redis.xrevrange(streamKey, '+', '-', 'COUNT', 1);
      const raw = entries[0][1];
      const fields: Record<string, string> = {};
      for (let i = 0; i < raw.length; i += 2) fields[raw[i]] = raw[i + 1];

      // 기존 스프링 컨슈머가 이름으로 읽는 필드는 형식 그대로다.
      expect(Object.keys(fields).sort()).toEqual(
        [
          'content',
          'createdAt',
          'imageIds',
          'messageId',
          'messageType',
          'roomId',
          'senderId',
          'traceparent',
        ].sort(),
      );
      expect(fields.imageIds).toBe('[]');
      expect(fields.createdAt).toMatch(/^\d+$/);

      // traceparent 는 발행 span 을 가리키고, 발행 span 은 소켓 이벤트 루트 span 의 자식이다.
      const spans = tracing.exporter.getFinishedSpans();
      const producer = spans.find(
        (s) =>
          s.kind === SpanKind.PRODUCER &&
          fields.traceparent ===
            `00-${s.spanContext().traceId}-${s.spanContext().spanId}-01`,
      );
      expect(producer).toBeDefined();
      const event = spans.find(
        (s) => s.spanContext().spanId === producer!.parentSpanContext?.spanId,
      );
      expect(event?.name).toBe('socket.io sendMessage');
      expect(event?.parentSpanContext).toBeUndefined();
      expect(JSON.stringify(spans.map((s) => s.attributes))).not.toContain(
        '안녕하세요',
      );
    });
  });

  describe('handleConnection', () => {
    it('토큰 없이 연결하면 connect_error가 발생한다', async () => {
      const port = getPort();
      await new Promise<void>((resolve, reject) => {
        const socket = io(`http://localhost:${port}/api/chat`, {
          auth: { token: '' },
          transports: ['websocket'],
        });
        const timer = setTimeout(
          () => reject(new Error('connect_error timeout')),
          5000,
        );
        socket.on('connect_error', () => {
          clearTimeout(timer);
          socket.close();
          resolve();
        });
      });
    });

    it('만료된 토큰으로 연결하면 connect_error가 발생한다', async () => {
      const expiredToken = jwt.sign({ sub: 'expired-user' }, JWT_SECRET, {
        expiresIn: '-1s',
      });
      const port = getPort();
      await new Promise<void>((resolve, reject) => {
        const socket = io(`http://localhost:${port}/api/chat`, {
          auth: { token: expiredToken },
          transports: ['websocket'],
        });
        const timer = setTimeout(
          () => reject(new Error('connect_error timeout')),
          5000,
        );
        socket.on('connect_error', () => {
          clearTimeout(timer);
          socket.close();
          resolve();
        });
      });
    });
  });

  describe('joinRoom / leaveRoom', () => {
    const roomId = 88;
    const memberId = 2;
    const nickname = 'roomTester';
    const phoneNumber = 'test-phone-002';

    let sender: Socket;
    let receiver: Socket;
    let senderToken: string;
    let receiverToken: string;

    beforeAll(async () => {
      senderToken = await seedAuthCache(phoneNumber, memberId, nickname);
      receiverToken = await seedAuthCache('receiver-phone', 3, 'receiver');

      const port = getPort();
      sender = await connect(port, `Bearer ${senderToken}`);
      receiver = await connect(port, receiverToken);

      await new Promise((r) => setTimeout(r, 300));

      sender.emit('joinRoom', roomId);
      receiver.emit('joinRoom', roomId);
      await new Promise((r) => setTimeout(r, 300));
    });

    afterAll(async () => {
      sender.disconnect();
      receiver.disconnect();
      await redis.del(authCacheKey(senderToken));
      await redis.del(authCacheKey(receiverToken));
      await redis.del(chatStreamKey(roomId));
    });

    it('같은 방의 다른 클라이언트에게 receiveMessage가 전달된다', async () => {
      const receiverPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('receiveMessage timeout')),
            5000,
          );
          receiver.on('receiveMessage', (data: Record<string, unknown>) => {
            clearTimeout(timer);
            resolve(data);
          });
        },
      );

      sender.emit('sendMessage', {
        roomId,
        content: '브로드캐스트 테스트',
        imageIds: [],
        messageType: 'TEXT',
      });

      const received = await receiverPromise;
      expect(received.content).toBe('브로드캐스트 테스트');
      expect(received.isMine).toBe(false);
    });

    function nextEvent(
      client: Socket,
      event: string,
    ): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        const listener = (payload: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(payload);
        };
        const timer = setTimeout(() => {
          client.off(event, listener);
          reject(new Error(`${event} timeout`));
        }, 7000);
        client.once(event, listener);
      });
    }

    afterEach(() => {
      sendableStatus = 200;
      imageResponse = undefined;
    });

    it.each([null, ''])(
      '캡션 %p IMAGE의 실제 메타데이터를 양쪽에 전송한다',
      async (content) => {
        const images = [
          { imageId: 12, imageUrl: 'https://images.example/12.jpg' },
          { imageId: 11, imageUrl: 'https://images.example/11.jpg' },
          { imageId: 12, imageUrl: 'https://images.example/12.jpg' },
        ];
        imageResponse = { images };
        const ownEvent = nextEvent(sender, 'receiveMessage');
        const otherEvent = nextEvent(receiver, 'receiveMessage');
        const before = await redis.xlen(chatStreamKey(roomId));

        sender.emit('sendMessage', {
          roomId,
          content,
          imageIds: [12, 11, 12],
          messageType: 'IMAGE',
        });

        const [own, other] = await Promise.all([ownEvent, otherEvent]);
        expect(own).toMatchObject({
          roomId,
          images,
          isMine: true,
          messageType: 'IMAGE',
        });
        expect(other).toEqual({ ...own, isMine: false });
        expect(requestedImageIds).toEqual(['12', '11', '12']);
        expect(sendableAuthorization).toMatch(/^Bearer /);
        expect(
          jwt.verify(sendableAuthorization?.slice(7) ?? '', JWT_SECRET),
        ).toMatchObject({ sub: phoneNumber });
        expect(await redis.xlen(chatStreamKey(roomId))).toBe(before + 1);
        const entries = await redis.xrevrange(
          chatStreamKey(roomId),
          '+',
          '-',
          'COUNT',
          1,
        );
        const fields: Record<string, string> = {};
        for (let i = 0; i < entries[0][1].length; i += 2) {
          fields[entries[0][1][i]] = entries[0][1][i + 1];
        }
        expect(JSON.parse(fields.imageIds)).toEqual([12, 11, 12]);
        expect(fields.messageType).toBe('IMAGE');
      },
    );

    it.each([
      [404, undefined],
      [403, undefined],
      [500, undefined],
      [200, undefined],
      [200, { images: [] }],
      [200, { images: [{ imageId: 11, imageUrl: '' }] }],
    ])(
      '메타데이터 응답 %p / %p 실패 시 발행과 성공 이벤트가 없다',
      async (status, body) => {
        sendableStatus = status;
        imageResponse = body;
        const before = await redis.xlen(chatStreamKey(roomId));
        const successes: unknown[] = [];
        const recordSuccess = (value: unknown) => successes.push(value);
        sender.on('receiveMessage', recordSuccess);
        receiver.on('receiveMessage', recordSuccess);
        sender.on('updateRoomList', recordSuccess);
        receiver.on('updateRoomList', recordSuccess);
        try {
          const error = nextEvent(sender, 'error');
          sender.emit('sendMessage', {
            roomId,
            content: null,
            imageIds: [11],
            messageType: 'IMAGE',
          });
          expect(await error).toHaveProperty('message');
          expect(await redis.xlen(chatStreamKey(roomId))).toBe(before);
          expect(successes).toEqual([]);
        } finally {
          sender.off('receiveMessage', recordSuccess);
          receiver.off('receiveMessage', recordSuccess);
          sender.off('updateRoomList', recordSuccess);
          receiver.off('updateRoomList', recordSuccess);
        }
      },
    );

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
      '유효하지 않은 이미지 ID %p는 발행되지 않는다',
      async (imageId) => {
        const before = await redis.xlen(chatStreamKey(roomId));
        const error = nextEvent(sender, 'exception');
        sender.emit('sendMessage', {
          roomId,
          imageIds: [imageId],
          messageType: 'IMAGE',
        });
        await error;
        expect(await redis.xlen(chatStreamKey(roomId))).toBe(before);
      },
    );

    // 연결 시 참여 중인 모든 방에 자동 join 하므로, 화면을 벗어나 leaveRoom 을 보내도
    // 방에서 내보내지 않는다. 내보내면 목록 화면에 있는 동안 새 메시지를 받지 못한다.
    it('leaveRoom 을 보내도 참여자는 계속 메시지를 받는다', async () => {
      receiver.emit('leaveRoom', roomId);
      await new Promise((r) => setTimeout(r, 100));

      const received = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        receiver.once('receiveMessage', () => {
          clearTimeout(timer);
          resolve(true);
        });
        sender.emit('sendMessage', {
          roomId,
          content: 'leaveRoom 후에도 받아야 함',
          imageIds: [],
          messageType: 'TEXT',
        });
      });

      expect(received).toBe(true);
    });
  });

  describe('internal metrics listener', () => {
    function get(port: number, path: string) {
      return new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          http
            .get({ host: '127.0.0.1', port, path }, (res) => {
              let body = '';
              res.on('data', (c: Buffer) => (body += c.toString()));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            })
            .on('error', reject);
        },
      );
    }

    it('별도 내부 포트의 /metrics 로 계약 지표를 노출한다', async () => {
      const metricsPort = app.get(MetricsService).port!;
      expect(metricsPort).toBeGreaterThan(0);
      expect(metricsPort).not.toBe(getPort());

      const { status, body } = await get(metricsPort, '/metrics');

      expect(status).toBe(200);
      expect(body).toContain('gwangsan_chat_connections ');
      expect(body).toMatch(
        /gwangsan_chat_events_total\{event="sendMessage",outcome="success"\} [1-9]/,
      );
      expect(body).toMatch(
        /gwangsan_chat_events_total\{event="sendMessage",outcome="rejected"\} [1-9]/,
      );
      expect(body).toMatch(
        /gwangsan_chat_publish_duration_seconds_count\{outcome="success"\} [1-9]/,
      );
      expect(body).toContain('le="0.005"');
      expect(body).toContain('le="60"');
      expect(body).toContain('process_cpu_seconds_total');
    });

    it('라벨 값은 고정 목록뿐이다(방/회원/메시지 ID 없음)', async () => {
      const { body } = await get(app.get(MetricsService).port!, '/metrics');
      const values = new Set<string>();
      for (const line of body.split('\n')) {
        if (!line.startsWith('gwangsan_chat_')) continue;
        for (const m of line.matchAll(/(\w+)="([^"]*)"/g)) {
          if (m[1] !== 'le') values.add(`${m[1]}=${m[2]}`);
        }
      }
      const allowed = new Set([
        ...[
          'connect',
          'disconnect',
          'joinRoom',
          'leaveRoom',
          'sendMessage',
          'other',
        ].map((e) => `event=${e}`),
        ...['success', 'rejected', 'error', 'ignored'].map(
          (o) => `outcome=${o}`,
        ),
      ]);
      for (const value of values) expect(allowed).toContain(value);
    });

    it('공개 앱 포트에서는 /metrics 를 제공하지 않는다', async () => {
      const res = await request(app.getHttpServer()).get('/metrics');
      expect(res.status).toBe(404);
    });
  });

  describe('transaction-state internal event', () => {
    const roomId = 77;
    const targetMemberId = 4;
    const otherMemberId = 5;
    const targetPhoneNumber = 'test-phone-003';
    const otherPhoneNumber = 'test-phone-004';
    let targetSocket: Socket;
    let otherSocket: Socket;
    let targetToken: string;
    let otherToken: string;

    beforeAll(async () => {
      targetToken = await seedAuthCache(
        targetPhoneNumber,
        targetMemberId,
        'transaction-listener',
      );
      otherToken = await seedAuthCache(
        otherPhoneNumber,
        otherMemberId,
        'other-listener',
      );
      targetSocket = await connect(getPort(), targetToken);
      otherSocket = await connect(getPort(), otherToken);
      targetSocket.emit('joinRoom', roomId);
      otherSocket.emit('joinRoom', roomId);
      await new Promise((r) => setTimeout(r, 100));
    });

    afterAll(async () => {
      targetSocket.disconnect();
      otherSocket.disconnect();
      await redis.del(authCacheKey(targetToken));
      await redis.del(authCacheKey(otherToken));
    });

    it('내부 API 호출 시 방 참여자 양쪽 모두에게 transactionStateChanged 이벤트를 보낸다', async () => {
      const createdAt = new Date().toISOString();
      const targetEventPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('transactionStateChanged timeout')),
            5000,
          );
          targetSocket.once(
            'transactionStateChanged',
            (data: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(data);
            },
          );
        },
      );
      const otherEventPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('상대방 transactionStateChanged timeout')),
            5000,
          );
          otherSocket.once(
            'transactionStateChanged',
            (data: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(data);
            },
          );
        },
      );

      await request(app.getHttpServer())
        .post('/api/internal/chat/transaction-state')
        .set('x-internal-secret', INTERNAL_API_SECRET)
        .send({
          roomId,
          targetMemberId,
          productId: 123,
          isCompleted: true,
          createdAt,
        })
        .expect(201, { ok: true });

      const expected = {
        roomId,
        targetMemberId,
        productId: 123,
        isCompleted: true,
        createdAt,
      };
      // 거래 상태는 방 단위 상태이므로 targetMemberId 가 지정돼도 양쪽 다 받아야 한다.
      await expect(targetEventPromise).resolves.toMatchObject(expected);
      await expect(otherEventPromise).resolves.toMatchObject(expected);
    });

    it('isReserved가 포함되면 whitelist에 걸리지 않고 이벤트에 실려간다', async () => {
      const createdAt = new Date().toISOString();
      const targetEventPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('transactionStateChanged timeout')),
            5000,
          );
          targetSocket.once(
            'transactionStateChanged',
            (data: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(data);
            },
          );
        },
      );

      await request(app.getHttpServer())
        .post('/api/internal/chat/transaction-state')
        .set('x-internal-secret', INTERNAL_API_SECRET)
        .send({
          roomId,
          targetMemberId,
          productId: 123,
          isCompleted: false,
          isReserved: true,
          createdAt,
        })
        .expect(201, { ok: true });

      await expect(targetEventPromise).resolves.toMatchObject({
        roomId,
        targetMemberId,
        productId: 123,
        isCompleted: false,
        isReserved: true,
        createdAt,
      });
    });

    it('requestedBySeller가 whitelist에 걸리지 않고 이벤트에 실려간다', async () => {
      const createdAt = new Date().toISOString();
      const eventPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('transactionStateChanged timeout')),
            5000,
          );
          targetSocket.once(
            'transactionStateChanged',
            (data: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(data);
            },
          );
        },
      );

      await request(app.getHttpServer())
        .post('/api/internal/chat/transaction-state')
        .set('x-internal-secret', INTERNAL_API_SECRET)
        .send({
          roomId,
          productId: 123,
          isCompleted: false,
          isReserved: false,
          createdAt,
          requestedBySeller: true,
        })
        .expect(201, { ok: true });

      await expect(eventPromise).resolves.toMatchObject({
        roomId,
        productId: 123,
        isCompleted: false,
        isReserved: false,
        createdAt,
        requestedBySeller: true,
      });
    });

    // 거래 확정/롤백 후에는 활성 거래 요청이 없어 Spring 이 null 을 보낸다.
    // createdAt 이 필수 검증이면 이 요청이 400 으로 반려된다.
    it('활성 거래 요청이 없어 createdAt과 requestedBySeller가 null이어도 통과한다', async () => {
      const eventPromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('transactionStateChanged timeout')),
            5000,
          );
          targetSocket.once(
            'transactionStateChanged',
            (data: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(data);
            },
          );
        },
      );

      await request(app.getHttpServer())
        .post('/api/internal/chat/transaction-state')
        .set('x-internal-secret', INTERNAL_API_SECRET)
        .send({
          roomId,
          productId: 123,
          isCompleted: false,
          isReserved: false,
          createdAt: null,
          requestedBySeller: null,
        })
        .expect(201, { ok: true });

      const received = await eventPromise;
      expect(received).toMatchObject({
        roomId,
        productId: 123,
        isCompleted: false,
        isReserved: false,
      });
      expect(received.createdAt ?? null).toBeNull();
      expect(received.requestedBySeller ?? null).toBeNull();
    });

    it('내부 시크릿이 다르면 401을 반환한다', async () => {
      await request(app.getHttpServer())
        .post('/api/internal/chat/transaction-state')
        .set('x-internal-secret', 'wrong-secret')
        .send({
          roomId,
          targetMemberId,
          productId: 123,
          isCompleted: true,
          createdAt: new Date().toISOString(),
        })
        .expect(401);
    });
  });
});
