import { Injectable } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import axios, { AxiosInstance } from 'axios';
import { Agent as HttpAgent } from 'http';
import { Agent as HttpsAgent } from 'https';
import { ChatMessageRequest } from './dto/chat-message-request.dto';
import { ChatMessageResponseDto } from './dto/chat-message-response.dto';
import { LoggingUtil } from '../common/logging.util';
import {
  chatStreamKey,
  RedisStreamPublisher,
} from '../redis/redis-stream.publisher';
import { RedisService } from '../redis/redis.service';
import { ChatStreamMessageDto } from '../redis/dto/chat-stream-message.dto';
import { generateSnowflakeId } from '../common/snowflake.util';
import { ChatImageResponse } from './dto/chat-image-response.dto';
import { MessageType } from './dto/message-type.enum';

const SPRING_REQUEST_TIMEOUT_MS = 5000;
// 앱의 재전송·재연결 큐는 길어야 수 분이지만, 늦게 깨어난 기기를 위해 넉넉히 둔다.
const DEDUP_TTL_SECONDS = 60 * 60 * 24;
// 발행이 끝나기 전 키 값. 이때 온 재전송에 성공을 주면 첫 발행이 실패할 경우 메시지가 사라진다.
const DEDUP_PENDING = 'PENDING';
// ponytail: 회원당 5초에 10건까지. 여러 기기 합산이며, 넘으면 Spring 호출 전에 거부한다.
const SEND_RATE_LIMIT = 10;
const SEND_RATE_WINDOW_SECONDS = 5;

export interface SendMessageResult {
  response: ChatMessageResponseDto;
  /** 같은 clientMessageId로 이미 받은 메시지라 새로 발행하지 않았다. */
  duplicate: boolean;
}

@Injectable()
export class ChatService {
  private readonly httpClient: AxiosInstance = axios.create({
    timeout: SPRING_REQUEST_TIMEOUT_MS,
    httpAgent: new HttpAgent({ keepAlive: true }),
    httpsAgent: new HttpsAgent({ keepAlive: true }),
  });

  constructor(
    private readonly redisStreamPublisher: RedisStreamPublisher,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 접속한 회원이 참여 중인 채팅방 id 목록.
   *
   * 연결 시점(미들웨어) 자동 join 과 joinRoom 검증에 사용한다.
   * 방 목록 전체 대신 id 배열만 반환하는 경량 엔드포인트(/api/chat/rooms/ids)를 호출한다.
   */
  async fetchJoinedRoomIds(
    token: string,
    timeoutMs: number = SPRING_REQUEST_TIMEOUT_MS,
  ): Promise<number[]> {
    const springUrl = process.env.SPRING_SERVER_URL;
    if (!springUrl) {
      throw new Error('SPRING_SERVER_URL이 설정되지 않았습니다.');
    }

    const response = await this.httpClient.get<unknown>(
      `${springUrl}/api/chat/rooms/ids`,
      {
        headers: { Authorization: token },
        timeout: timeoutMs,
      },
    );

    if (!Array.isArray(response.data)) {
      throw new Error('참여 중인 채팅방 ID 목록 형식이 올바르지 않습니다.');
    }

    return response.data.filter(
      (roomId): roomId is number =>
        typeof roomId === 'number' &&
        Number.isSafeInteger(roomId) &&
        roomId >= 1,
    );
  }

  /**
   * 이 방에 메시지를 보낼 수 있는지 스프링에 확인한다.
   *
   * 차단 판정은 스프링만 알고 있고, 소켓 브로드캐스트는 스트림 발행 직후 바로
   * 나가므로 여기서 막지 않으면 상대 화면에 메시지가 그대로 뜬다.
   *
   * 검증 자체가 실패하면(타임아웃/5xx) 전송도 거부한다. 스프링이 죽어 있으면
   * 어차피 메시지가 저장되지 않으므로 뚫리는 쪽보다 막는 쪽이 낫다.
   *
   * ponytail: 메시지 1건당 내부 호출 1회. 부담되면 AuthService 처럼 Redis 캐시를
   * 두되, 차단 해제가 즉시 반영되도록 TTL 을 짧게 잡아야 한다.
   */
  private async assertSendable(
    roomId: number,
    token: string,
    imageIds?: number[],
  ): Promise<ChatImageResponse[] | null> {
    const springUrl = process.env.SPRING_SERVER_URL;
    if (!springUrl) {
      throw new Error('SPRING_SERVER_URL이 설정되지 않았습니다.');
    }

    try {
      const params = new URLSearchParams();
      for (const id of imageIds ?? []) params.append('imageIds', String(id));
      const response = await this.httpClient.get<unknown>(
        `${springUrl}/api/chat/room/${roomId}/sendable`,
        { headers: { Authorization: token }, params },
      );
      return imageIds ? this.parseImages(response.data, imageIds) : null;
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;

      LoggingUtil.error(
        'ChatService',
        `메시지 전송 가능 여부 확인 실패: roomId=${roomId}, status=${status ?? 'none'}`,
        error,
      );

      if (status === 403) {
        throw new WsException('차단한 사용자입니다.');
      }
      if (status === 404) {
        throw new WsException(
          imageIds
            ? '채팅방 또는 이미지를 확인할 수 없습니다.'
            : '채팅방을 찾을 수 없습니다.',
        );
      }
      throw new WsException('메시지를 전송할 수 없습니다.');
    }
  }

  private parseImages(data: unknown, imageIds: number[]): ChatImageResponse[] {
    if (
      !data ||
      typeof data !== 'object' ||
      !('images' in data) ||
      !Array.isArray(data.images) ||
      data.images.length !== imageIds.length
    ) {
      throw new WsException('이미지 정보를 확인할 수 없습니다.');
    }

    const remaining = new Map<number, number>();
    for (const id of imageIds) remaining.set(id, (remaining.get(id) ?? 0) + 1);
    const urls = new Map<number, string>();
    const rawImages: unknown[] = data.images;
    for (const image of rawImages) {
      if (
        !image ||
        typeof image !== 'object' ||
        !('imageId' in image) ||
        !('imageUrl' in image) ||
        typeof image.imageId !== 'number' ||
        !Number.isSafeInteger(image.imageId) ||
        image.imageId < 1 ||
        typeof image.imageUrl !== 'string' ||
        !image.imageUrl.trim()
      ) {
        throw new WsException('이미지 정보를 확인할 수 없습니다.');
      }
      const count = remaining.get(image.imageId) ?? 0;
      const previousUrl = urls.get(image.imageId);
      if (
        count === 0 ||
        (previousUrl !== undefined && previousUrl !== image.imageUrl)
      ) {
        throw new WsException('이미지 정보를 확인할 수 없습니다.');
      }
      remaining.set(image.imageId, count - 1);
      urls.set(image.imageId, image.imageUrl);
    }
    return imageIds.map((id) => {
      const url = urls.get(id);
      if (url === undefined)
        throw new WsException('이미지 정보를 확인할 수 없습니다.');
      return new ChatImageResponse(id, url);
    });
  }

  async sendMessage(
    message: ChatMessageRequest,
    memberId: number,
    nickname: string,
    token: string,
  ): Promise<SendMessageResult> {
    const sentInWindow = await this.redisService.incrementWithTtl(
      `chat:rate:${memberId}`,
      SEND_RATE_WINDOW_SECONDS,
    );
    if (sentInWindow > SEND_RATE_LIMIT) {
      throw new WsException(
        '메시지를 너무 자주 보내고 있습니다. 잠시 후 다시 시도해 주세요.',
      );
    }

    const images = await this.assertSendable(
      message.roomId,
      token,
      message.messageType === MessageType.IMAGE ? message.imageIds : undefined,
    );

    const streamKey = chatStreamKey(message.roomId);
    const messageId = generateSnowflakeId();
    const createdAt = new Date();
    const response = new ChatMessageResponseDto({
      messageId,
      roomId: message.roomId,
      content: message.content,
      messageType: message.messageType,
      createdAt,
      images,
      senderNickname: nickname,
      senderId: memberId,
      checked: false,
      clientMessageId: message.clientMessageId ?? null,
    });

    const dedupKey = message.clientMessageId
      ? `chat:dedup:${message.roomId}:${memberId}:${message.clientMessageId}`
      : null;
    if (
      dedupKey &&
      !(await this.redisService.setIfAbsent(
        dedupKey,
        DEDUP_PENDING,
        DEDUP_TTL_SECONDS,
      ))
    ) {
      const stored = await this.redisService.get(dedupKey);
      // 처리 중이거나 방금 실패해 키가 지워졌으면 앱이 다시 보내도록 오류로 돌려준다.
      if (!stored || stored === DEDUP_PENDING) {
        throw new WsException(
          '이전 전송을 처리 중입니다. 잠시 후 다시 시도해 주세요.',
        );
      }
      LoggingUtil.log(
        'ChatService',
        `중복 재전송 무시: roomId=${message.roomId}`,
      );
      return {
        response: JSON.parse(stored) as ChatMessageResponseDto,
        duplicate: true,
      };
    }

    try {
      const payload = ChatStreamMessageDto.from(
        messageId,
        message.roomId,
        memberId,
        message.content,
        message.messageType,
        message.imageIds,
        createdAt,
      );
      await this.redisStreamPublisher.publish(streamKey, payload.toFields());

      LoggingUtil.log(
        'ChatService',
        `메시지 스트림 발행 성공: roomId=${message.roomId}`,
      );
    } catch (error) {
      LoggingUtil.error(
        'ChatService',
        `메시지 스트림 발행 실패: roomId=${message.roomId}`,
        error,
      );
      // 키를 남기면 재전송이 저장되지 않은 메시지를 성공으로 돌려받아 메시지가 사라진다.
      if (dedupKey) {
        await this.redisService
          .del(dedupKey)
          .catch((delError: unknown) =>
            LoggingUtil.error(
              'ChatService',
              `중복 방지 키 삭제 실패: roomId=${message.roomId}`,
              delError,
            ),
          );
      }
      throw error;
    }

    if (dedupKey) {
      // 이미 발행됐으므로 실패해도 전송은 성공으로 둔다. 키가 PENDING 으로 남으면 재전송만 오류를 받는다.
      await this.redisService
        .set(dedupKey, JSON.stringify(response), DEDUP_TTL_SECONDS)
        .catch((setError: unknown) =>
          LoggingUtil.error(
            'ChatService',
            `중복 방지 응답 저장 실패: roomId=${message.roomId}`,
            setError,
          ),
        );
    }
    return { response, duplicate: false };
  }
}
