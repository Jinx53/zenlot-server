import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

// The production ValidationPipe enables implicit conversion. In particular,
// Boolean("false") is true. Keep the literal JSON fields before validation.
const raw = ({ obj, key }: { obj: Record<string, unknown>; key: string }) =>
  obj[key];

export class UpdateMarketingConsentDto {
  @ApiProperty({
    description: 'Revision returned by GET marketing/preferences',
  })
  @Transform(raw)
  @IsInt()
  @Min(0)
  revision!: number;

  @ApiPropertyOptional({ description: 'Required for an affirmative opt-in' })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(raw)
  @IsString()
  @MaxLength(64)
  noticeVersion?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(raw)
  @IsBoolean()
  productUpdates?: boolean;

  @ApiPropertyOptional()
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(raw)
  @IsBoolean()
  tradingTips?: boolean;
}
