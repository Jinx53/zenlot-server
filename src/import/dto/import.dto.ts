import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsISO8601,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
  ValidateIf,
} from 'class-validator';

export class ExpectedVersionDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  expectedVersion!: number;
}

export class ItemDecisionDto {
  @IsUUID()
  itemId!: string;

  @ValidateIf((_, value) => value !== null)
  @IsIn(['import', 'link', 'keep_both', 'skip'])
  decision!: 'import' | 'link' | 'keep_both' | 'skip' | null;

  /**
   * For `link`: the revision of the manual trade the trader saw (the
   * candidate's `revision` from the item list). A link approves only that
   * version of the trade.
   */
  @IsOptional()
  @IsISO8601()
  candidateRevision?: string;
}

export class ReviewImportDto extends ExpectedVersionDto {
  /** { kind: 'fixed', offsetMinutes } or { kind: 'iana', zone }; validated in the service. */
  @IsOptional()
  @IsObject()
  clockRule?: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  confirmClock?: boolean;

  @IsOptional()
  @IsBoolean()
  confirmAccount?: boolean;

  /** Broker symbol → instrument (EURUSD) to accept, or null to decline. */
  @IsOptional()
  @IsObject()
  symbolMappings?: Record<string, string | null>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ItemDecisionDto)
  decisions?: ItemDecisionDto[];
}

export class ListItemsQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^[a-z_,]{1,120}$/)
  disposition?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,200}$/)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ListReceiptsQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,200}$/)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ExchangeCodeDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{20,64}$/)
  code!: string;
}

/** Web uploader sign-in on a direct visit (SCRUM-103). */
export class WebSignInDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(256)
  password!: string;
}
