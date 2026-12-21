import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import { validate } from 'class-validator';
import { ChatService } from './chat.service';
import { ChatMessageRequest } from './dto/chat-message-request.dto';
import { MessageType } from './dto/message-type.enum';
import { RedisStreamPublisher } from '../redis/redis-stream.publisher';
import { RedisService } from '../redis/redis.service';

describe('ChatService image metadata', () => {
  let server: Server;
  let service: ChatService;
  let body: unknown;
  let status: number;
  let stall: boolean;
  let requestCount: number;
  let requestUrl: string | undefined;
  let authorization: string | undefined;
  const publish = jest.fn().mockResolvedValue('1-0');
  const store = new Map<string, string>();
  const counters = new Map<string, number>();
  const redis = {
    incrementWithTtl: jest.fn((key: string) => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return Promise.resolve(next);
    }),
    setIfAbsent: jest.fn((key: string, value: string) => {
      if (store.has(key)) return Promise.resolve(false);
      store.set(key, value);
      return Promise.resolve(true);
    }),
    get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: jest.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    del: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
  };
  const originalUrl = process.env.SPRING_SERVER_URL;
  const images = [
    { imageId: 12, imageUrl: 'https://images.test/twelve.png' },
    { imageId: 11, imageUrl: 'https://images.test/eleven.png' },
    { imageId: 12, imageUrl: 'https://images.test/twelve.png' },
  ];
  const message: ChatMessageRequest = {
    roomId: 42,
    content: null,
    messageType: MessageType.IMAGE,
    imageIds: [12, 11, 12],
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      requestCount += 1;
      requestUrl = req.url;
      authorization = req.headers.authorization;
      if (stall) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }
    process.env.SPRING_SERVER_URL = `http://127.0.0.1:${address.port}`;
    const module = await Test.createTestingModule({
      providers: [
        ChatService,
        { provide: RedisStreamPublisher, useValue: { publish } },
        { provide: RedisService, useValue: redis },
      ],
    }).compile();
    service = module.get(ChatService);
  });

  beforeEach(() => {
    publish.mockClear();
    store.clear();
    counters.clear();
    status = 200;
    stall = false;
    requestCount = 0;
    body = { images };
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalUrl === undefined) delete process.env.SPRING_SERVER_URL;
    else process.env.SPRING_SERVER_URL = originalUrl;
  });

  it('returns authoritative images in request order and preserves stream IDs', async () => {
    const { response } = await service.sendMessage(
      message,
      9,
      'sender',
      'Bearer test',
    );

    expect(response.images).toEqual(images);
    expect(response.content).toBeNull();
    expect(response.senderId).toBe(9);
    expect(authorization).toBe('Bearer test');
    const url = new URL(requestUrl ?? '', 'http://spring.test');
    expect(url.pathname).toBe('/api/chat/room/42/sendable');
    expect(url.searchParams.getAll('imageIds')).toEqual(['12', '11', '12']);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      'chat:messages:10',
      expect.objectContaining({
        roomId: '42',
        imageIds: '[12,11,12]',
        messageType: 'IMAGE',
      }),
    );
  });

  it.each([
    [1, 'chat:messages:1'],
    [16, 'chat:messages:0'],
    [17, 'chat:messages:1'],
    [31, 'chat:messages:15'],
    [32, 'chat:messages:0'],
    [99, 'chat:messages:3'],
  ])(
    'publishes room %i to partition stream key %s with roomId in payload',
    async (roomId, expectedKey) => {
      body = undefined;
      await service.sendMessage(
        {
          roomId,
          content: 'hi',
          messageType: MessageType.TEXT,
          imageIds: [],
        },
        9,
        'sender',
        'Bearer test',
      );

      expect(publish).toHaveBeenCalledWith(
        expectedKey,
        expect.objectContaining({ roomId: String(roomId) }),
      );
    },
  );

  it('restores request order when metadata arrives in another order', async () => {
    body = { images: [images[1], images[0], images[2]] };
    expect(
      (await service.sendMessage(message, 9, 'sender', 'Bearer test')).response
        .images,
    ).toEqual(images);
  });

  it('keeps TEXT images null and makes the legacy request without imageIds', async () => {
    body = undefined;
    const { response } = await service.sendMessage(
      {
        ...message,
        messageType: MessageType.TEXT,
        content: 'hello',
        imageIds: [],
      },
      9,
      'sender',
      'Bearer test',
    );
    expect(response.images).toBeNull();
    expect(response.content).toBe('hello');
    expect(requestUrl).toBe('/api/chat/room/42/sendable');
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    null,
    {},
    { images: null },
    { images: [] },
    { images: images.slice(0, 2) },
    {
      images: [
        images[0],
        images[1],
        { imageId: 99, imageUrl: 'https://images.test/x' },
      ],
    },
    {
      images: images.map((image) => ({
        ...image,
        imageId: String(image.imageId),
      })),
    },
    { images: images.map((image) => ({ ...image, imageUrl: ' ' })) },
    { images: images.map((image) => ({ ...image, imageUrl: null })) },
    {
      images: [
        images[0],
        images[1],
        { imageId: 12, imageUrl: 'https://images.test/conflict' },
      ],
    },
  ])('rejects invalid metadata before publication: %j', async (invalidBody) => {
    body = invalidBody;
    await expect(
      service.sendMessage(message, 9, 'sender', 'Bearer test'),
    ).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 500])(
    'does not publish on Spring HTTP %s',
    async (httpStatus) => {
      status = httpStatus;
      await expect(
        service.sendMessage(message, 9, 'sender', 'Bearer test'),
      ).rejects.toThrow(
        httpStatus === 404
          ? '채팅방 또는 이미지를 확인할 수 없습니다.'
          : undefined,
      );
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it('times out before publication without retrying the metadata request', async () => {
    stall = true;
    await expect(
      service.sendMessage(message, 9, 'sender', 'Bearer test'),
    ).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(requestCount).toBe(1);
  }, 10000);

  it('does not fetch again after Redis accepts the message', async () => {
    publish.mockImplementationOnce(() => {
      status = 500;
      return Promise.resolve('1-0');
    });
    expect(
      (await service.sendMessage(message, 9, 'sender', 'Bearer test')).response
        .images,
    ).toEqual(images);
    expect(requestCount).toBe(1);
  });

  it('does not automatically republish when Redis acknowledgement fails', async () => {
    publish.mockRejectedValueOnce(new Error('Redis acknowledgement lost'));
    await expect(
      service.sendMessage(message, 9, 'sender', 'Bearer test'),
    ).rejects.toThrow('Redis acknowledgement lost');
    expect(requestCount).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  describe('clientMessageId', () => {
    const retry = { ...message, clientMessageId: 'temp-1' };

    it('returns the first message for a resend without publishing again', async () => {
      const first = await service.sendMessage(retry, 9, 'sender', 'Bearer t');
      const second = await service.sendMessage(retry, 9, 'sender', 'Bearer t');

      expect(first.duplicate).toBe(false);
      expect(first.response.clientMessageId).toBe('temp-1');
      expect(second.duplicate).toBe(true);
      expect(second.response.messageId).toBe(first.response.messageId);
      expect(second.response.images).toEqual(images);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('treats other senders, rooms and missing IDs as new messages', async () => {
      await service.sendMessage(retry, 9, 'sender', 'Bearer t');
      await service.sendMessage(retry, 10, 'other', 'Bearer t');
      await service.sendMessage({ ...retry, roomId: 43 }, 9, 'sender', 'B');
      await service.sendMessage(message, 9, 'sender', 'Bearer t');
      await service.sendMessage(message, 9, 'sender', 'Bearer t');

      expect(publish).toHaveBeenCalledTimes(5);
    });

    it('rejects a resend while the first is publishing, so a failed first is not lost', async () => {
      let failFirst!: (error: Error) => void;
      publish.mockImplementationOnce(
        () => new Promise((_, reject) => (failFirst = reject)),
      );
      const first = service.sendMessage(retry, 9, 'sender', 'Bearer t');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(publish).toHaveBeenCalledTimes(1);

      await expect(
        service.sendMessage(retry, 9, 'sender', 'Bearer t'),
      ).rejects.toThrow('이전 전송을 처리 중입니다');

      failFirst(new Error('redis down'));
      await expect(first).rejects.toThrow('redis down');
      const resent = await service.sendMessage(retry, 9, 'sender', 'Bearer t');
      expect(resent.duplicate).toBe(false);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('lets a resend publish after the first publication failed', async () => {
      publish.mockRejectedValueOnce(new Error('redis down'));
      await expect(
        service.sendMessage(retry, 9, 'sender', 'Bearer t'),
      ).rejects.toThrow('redis down');

      const resent = await service.sendMessage(retry, 9, 'sender', 'Bearer t');

      expect(resent.duplicate).toBe(false);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it.each(['', 'x'.repeat(101), 123])(
      'rejects invalid clientMessageId %j',
      async (clientMessageId) => {
        const request = Object.assign(new ChatMessageRequest(), message, {
          clientMessageId,
        });
        const errors = await validate(request);
        expect(
          errors.some((error) => error.property === 'clientMessageId'),
        ).toBe(true);
      },
    );
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid request image ID %s',
    async (id) => {
      const request = Object.assign(new ChatMessageRequest(), message, {
        imageIds: [id],
      });
      const errors = await validate(request);
      expect(errors.some((error) => error.property === 'imageIds')).toBe(true);
    },
  );

  describe('request limits', () => {
    it('rejects content longer than 1000 characters', async () => {
      const ok = Object.assign(new ChatMessageRequest(), message, {
        content: 'x'.repeat(1000),
      });
      const tooLong = Object.assign(new ChatMessageRequest(), message, {
        content: 'x'.repeat(1001),
      });
      expect(await validate(ok)).toEqual([]);
      expect(
        (await validate(tooLong)).some((e) => e.property === 'content'),
      ).toBe(true);
    });

    it('rejects more than 10 image IDs', async () => {
      const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
      const ok = Object.assign(new ChatMessageRequest(), message, {
        imageIds: ids(10),
      });
      const tooMany = Object.assign(new ChatMessageRequest(), message, {
        imageIds: ids(11),
      });
      expect(await validate(ok)).toEqual([]);
      expect(
        (await validate(tooMany)).some((e) => e.property === 'imageIds'),
      ).toBe(true);
    });

    it('rejects messages over the per-member send rate without publishing', async () => {
      body = undefined;
      const text = {
        ...message,
        messageType: MessageType.TEXT,
        content: 'hi',
        imageIds: [],
      };
      for (let i = 0; i < 10; i++) {
        await service.sendMessage(text, 9, 'sender', 'Bearer t');
      }
      requestCount = 0;

      await expect(
        service.sendMessage(text, 9, 'sender', 'Bearer t'),
      ).rejects.toThrow('잠시 후 다시 시도해 주세요');
      expect(publish).toHaveBeenCalledTimes(10);
      expect(requestCount).toBe(0);
      // 다른 회원은 영향을 받지 않는다.
      await service.sendMessage(text, 10, 'other', 'Bearer t');
      expect(publish).toHaveBeenCalledTimes(11);
      expect(redis.incrementWithTtl).toHaveBeenCalledWith(
        'chat:rate:9',
        expect.any(Number),
      );
    });
  });

  describe('fetchJoinedRoomIds', () => {
    it('GET /api/chat/rooms/ids 를 호출하고 유효한 방 ID 배열을 반환한다', async () => {
      body = [3, 7, 0, -1, 1.5, '9', null, 42];

      const result = await service.fetchJoinedRoomIds('Bearer room-token');

      expect(requestUrl).toBe('/api/chat/rooms/ids');
      expect(authorization).toBe('Bearer room-token');
      expect(result).toEqual([3, 7, 42]);
    });

    it('참여 방이 없으면 빈 배열을 반환한다', async () => {
      body = [];

      const result = await service.fetchJoinedRoomIds('Bearer empty-token');

      expect(requestUrl).toBe('/api/chat/rooms/ids');
      expect(result).toEqual([]);
    });

    it.each([null, {}, 'not-an-array'])(
      '배열이 아닌 응답(%j)이면 오류를 던진다',
      async (invalidBody) => {
        body = invalidBody;

        await expect(
          service.fetchJoinedRoomIds('Bearer bad-body'),
        ).rejects.toThrow('참여 중인 채팅방 ID 목록 형식이 올바르지 않습니다.');
      },
    );

    it('Spring 500 응답 시 폴백 없이 실패한다', async () => {
      status = 500;
      body = { message: 'internal error' };

      await expect(
        service.fetchJoinedRoomIds('Bearer err-token'),
      ).rejects.toThrow();
      expect(requestCount).toBe(1);
      expect(requestUrl).toBe('/api/chat/rooms/ids');
    });

    it('지정한 시도별 타임아웃(timeoutMs) 안에 응답이 없으면 실패한다', async () => {
      stall = true;
      const started = Date.now();

      await expect(
        service.fetchJoinedRoomIds('Bearer slow-token', 150),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });
});
