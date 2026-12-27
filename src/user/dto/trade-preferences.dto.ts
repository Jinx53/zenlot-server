import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsPositive,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

/** A narrow patch: only explicitly changed preferences are written. */
export class TradePreferencesDto {
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedProfileRevision: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  togglePipValue?: boolean;

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @IsNumber({}, { each: true })
  @IsPositive({ each: true })
  stopLoss?: number[];

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @IsNumber({}, { each: true })
  @IsPositive({ each: true })
  takeProfit?: number[];
}
