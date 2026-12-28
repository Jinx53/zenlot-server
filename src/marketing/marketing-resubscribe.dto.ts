import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Min } from 'class-validator';

export const MARKETING_TOPICS = ['productUpdates', 'tradingTips'] as const;
export type MarketingTopic = (typeof MARKETING_TOPICS)[number];
const raw = ({ obj, key }: { obj: Record<string, unknown>; key: string }) =>
  obj[key];

export class MarketingResubscribeDto {
  @Transform(raw)
  @IsIn(MARKETING_TOPICS)
  topic!: MarketingTopic;

  @Transform(raw)
  @IsInt()
  @Min(0)
  revision!: number;
}

export class ResubscribeListDto {
  @IsIn(['local', 'staging', 'production'])
  environment!: string;

  @IsOptional()
  @IsIn(['pending', 'reviewed', 'declined', 'cancelled'])
  status?: string;

  @IsOptional()
  @IsUUID('4')
  cursor?: string;
}

export class ResubscribeResolveDto {
  @Transform(raw)
  @IsIn(['local', 'staging', 'production'])
  environment!: string;

  @Transform(raw)
  @IsIn(['reviewed', 'declined'])
  status!: 'reviewed' | 'declined';
}
