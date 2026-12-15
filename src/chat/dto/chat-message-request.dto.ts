import {
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Min,
  Max,
} from 'class-validator';
import { MessageType } from './message-type.enum';

export class ChatMessageRequest {
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  roomId: number;

  @IsString()
  @IsOptional()
  content: string | null;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(Number.MAX_SAFE_INTEGER, { each: true })
  imageIds: number[] = [];

  @IsEnum(MessageType)
  messageType: MessageType;

  /** 앱이 만든 임시 ID. 같은 ID로 다시 보내면 새 메시지를 만들지 않는다. */
  @IsOptional()
  @IsString()
  @Length(1, 100)
  clientMessageId?: string;
}
