import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  BROADCAST_ENVIRONMENTS,
  BroadcastEnvironment,
} from './broadcast-config';

export const BROADCAST_CHANNELS = ['inbox', 'inboxAndPush'] as const;
export type BroadcastChannel = (typeof BROADCAST_CHANNELS)[number];

export class BroadcastEnvironmentDto {
  @IsIn(BROADCAST_ENVIRONMENTS)
  environment: BroadcastEnvironment;
}

export class BroadcastPreviewDto extends BroadcastEnvironmentDto {
  @IsUUID('4')
  requestId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Matches(/^[^\u0000-\u001f\u007f]+$/u)
  title: string;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  @Matches(/^[^\u0000-\u0009\u000b-\u001f\u007f]+$/u)
  body: string;

  @IsIn(BROADCAST_CHANNELS)
  channel: BroadcastChannel;

  // The dashboard converts local date/time to an explicit UTC instant.
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  scheduledAt?: string;
}

export class BroadcastConfirmDto extends BroadcastEnvironmentDto {
  @IsInt()
  @Min(1)
  @Max(5000)
  expectedCount: number;

  @IsString()
  @MaxLength(40)
  confirmation: string;
}
