import { Test } from '@nestjs/testing';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatService } from '../chat/chat.service';
import { AuthService } from '../auth/auth.service';
import { ChatNotificationService } from '../chat/chat-notification.service';
import { TelemetryModule } from '../telemetry/telemetry.module';
import { MetricsService } from '../telemetry/metrics.service';
import { RedisModule } from './redis.module';

describe('RedisModule shutdown order', () => {
  it('소켓 드레인(beforeApplicationShutdown)이 끝난 뒤 Redis 를 닫는다', async () => {
    const order: string[] = [];
    const mockRedisClient = {
      quit: jest.fn(() => {
        order.push('redis:quit');
        return Promise.resolve('OK');
      }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [TelemetryModule, RedisModule],
      providers: [
        ChatGateway,
        {
          provide: ChatService,
          useValue: { sendMessage: jest.fn(), fetchJoinedRoomIds: jest.fn() },
        },
        { provide: AuthService, useValue: { validateToken: jest.fn() } },
        {
          provide: ChatNotificationService,
          useValue: { setServer: jest.fn() },
        },
      ],
    })
      .overrideProvider('REDIS_CLIENT')
      .useValue(mockRedisClient)
      .overrideProvider(MetricsService)
      .useValue({
        trackConnections: jest.fn(),
        recordEvent: jest.fn(),
        recordPublish: jest.fn(),
      })
      .compile();

    const app = moduleRef.createNestApplication();
    await app.init();

    const gateway = app.get(ChatGateway);
    const socket = {
      id: 's-1',
      conn: {
        close: jest.fn(() => order.push('socket:close')),
      },
    };
    gateway.server = {
      sockets: new Map([['s-1', socket]]),
    } as never;

    await app.close();

    expect(order).toEqual(['socket:close', 'redis:quit']);
    expect(mockRedisClient.quit).toHaveBeenCalledTimes(1);
  });
});
