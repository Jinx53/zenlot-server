import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { TagDeltaDto } from '../../tags/tag-delta.dto';

export class TradeReflectionDto extends TagDeltaDto {
  @IsUUID()
  clientRequestId: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(250000)
  reflection?: string | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(50000)
  reflectionPlainText?: string | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsDateString({ strict: true, strictSeparator: true })
  baseReflectedAt?: string | null;
}

export class NeedsReflectionDto {
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1000000)
  offset?: number;
}
