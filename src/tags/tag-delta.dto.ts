import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsString, ValidateIf } from 'class-validator';

export class TagDeltaDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @ApiPropertyOptional({ type: [String] })
  addTags?: string[];

  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @ApiPropertyOptional({ type: [String] })
  removeTags?: string[];
}
