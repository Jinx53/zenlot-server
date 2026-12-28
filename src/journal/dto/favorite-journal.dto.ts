import { Transform, type TransformFnParams } from 'class-transformer';
import { IsBoolean } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class FavoriteJournalDto {
  // Global implicit conversion must never turn a JSON string "false" into true.
  @Transform(
    ({ obj, key }: TransformFnParams): unknown =>
      (obj as Record<string, unknown>)[key],
    { toClassOnly: true },
  )
  @IsBoolean()
  @ApiProperty({ description: 'Explicit desired favorite state' })
  isFavorite: boolean;
}
