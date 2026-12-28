import {
  IsOptional,
  ArrayMaxSize,
  IsISO8601,
  IsString,
  IsBoolean,
  IsArray,
  IsUUID,
  IsIn,
  Matches,
  ValidateIf,
} from 'class-validator';
import { Transform, type TransformFnParams } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

// Global implicit conversion would interpret the query string "false" as true.
const rawQuery = ({ obj, key }: TransformFnParams): unknown =>
  (obj as Record<string, unknown>)[key];
const queryBoolean = (params: TransformFnParams): unknown => {
  const value = rawQuery(params);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
};

export class SearchJournalDto {
  @IsUUID()
  @IsOptional()
  @ApiProperty({
    description: 'The user id to filter journals',
    required: false,
  })
  userId?: string;

  @IsString()
  @IsOptional()
  @ApiProperty({
    description: 'Text search query for plainText, title, tags, or symbol',
    required: false,
  })
  query?: string;

  @IsArray()
  @ArrayMaxSize(32)
  @IsString({ each: true })
  @IsOptional()
  @Transform(({ value }) =>
    value === undefined ? undefined : Array.isArray(value) ? value : [value],
  )
  @ApiProperty({
    description: 'Canonical tag keys corresponding to translated search labels',
    required: false,
    type: [String],
  })
  tagAliases?: string[];

  @IsString()
  @IsOptional()
  @ApiProperty({ description: 'Filter by currency symbol', required: false })
  symbol?: string;

  @IsArray()
  @IsOptional()
  @IsString({ each: true })
  @ApiProperty({
    description: 'Filter by tags array',
    required: false,
    type: [String],
  })
  tags?: string[];

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true })
  @ApiProperty({
    description: 'Start date for date range filter',
    required: false,
  })
  start?: string;

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true })
  @ApiProperty({
    description: 'End date for date range filter',
    required: false,
  })
  end?: string;

  @Transform(queryBoolean, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  @ApiProperty({ description: 'Filter by pinned status', required: false })
  isPinned?: boolean;

  @Transform(queryBoolean, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  @ApiProperty({ description: 'Filter by archived status', required: false })
  isArchived?: boolean;

  @Transform(queryBoolean, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  @ApiProperty({ description: 'Filter by favorite state', required: false })
  isFavorite?: boolean;

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['open', 'closed'])
  @ApiProperty({ required: false, enum: ['open', 'closed'] })
  tradeStatus?: 'open' | 'closed';

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['win', 'loss'])
  @ApiProperty({ required: false, enum: ['win', 'loss'] })
  outcome?: 'win' | 'loss';

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['buy', 'sell'])
  @ApiProperty({ required: false, enum: ['buy', 'sell'] })
  direction?: 'buy' | 'sell';

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['newest', 'oldest'])
  @ApiProperty({ required: false, enum: ['newest', 'oldest'] })
  sort?: 'newest' | 'oldest';

  @Transform(rawQuery, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/T.+(?:Z|[+-]\d{2}:\d{2})$/)
  @ApiProperty({
    description:
      'Exclusive end instant, including UTC offset; cannot be combined with end',
    required: false,
  })
  endExclusive?: string;
}
