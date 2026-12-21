import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { RedisService } from './redis.service';
import { RedisStreamPublisher } from './redis-stream.publisher';
import { LoggingUtil } from '../common/logging.util';

@Module({
  providers: [
    {
      provide: 'REDIS_CLIENT',
      useFactory: async (): Promise<Redis> => {
        const client = new Redis({
          host: process.env.REDIS_HOST ?? 'localhost',
          port: Number(process.env.REDIS_PORT ?? 6379),
        });

        client.on('error', (err) =>
          LoggingUtil.error('RedisModule', 'Redis 연결 오류', err),
        );

        await client.ping();
        LoggingUtil.log('RedisModule', 'Redis 연결 성공');

        return client;
      },
    },
    RedisService,
    RedisStreamPublisher,
  ],
  exports: [RedisService, RedisStreamPublisher],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject('REDIS_CLIENT') private readonly client: Redis) {}

  // beforeApplicationShutdown(소켓 종료·진행 중 메시지 대기)과 dispose(서버 종료)가 끝난 뒤 Redis 를 닫는다.
  async onApplicationShutdown(): Promise<void> {
    await this.client
      .quit()
      .catch((err: unknown) =>
        LoggingUtil.error('RedisModule', 'Redis 종료 오류', err),
      );
  }
}
