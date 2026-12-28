import { Transform, type TransformFnParams } from 'class-transformer';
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

// Nest globally enables implicit conversion. Read the unconverted input so
// "false" cannot become true, and "0"/false cannot become valid revisions.
// All fields are a strict JSON contract: no primitive or array coercion.
const rawJson = ({ obj, key }: TransformFnParams): unknown =>
  (obj as Record<string, unknown>)[key];

/** A narrow patch: only explicitly changed preferences are written. */
export class TradePreferencesDto {
  @Transform(rawJson, { toClassOnly: true })
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedProfileRevision: number;

  @Transform(rawJson, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  togglePipValue?: boolean;

  @Transform(rawJson, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @IsNumber({}, { each: true })
  @IsPositive({ each: true })
  stopLoss?: number[];

  @Transform(rawJson, { toClassOnly: true })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @IsNumber({}, { each: true })
  @IsPositive({ each: true })
  takeProfit?: number[];
}
