import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  Matches,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { EXPORT_REPORTS, type ExportReport } from '../export.constants';

const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class CreateReportExportDto {
  @ApiProperty({
    description: 'Reports to include; each becomes one sheet',
    enum: EXPORT_REPORTS,
    isArray: true,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(EXPORT_REPORTS.length)
  @ArrayUnique()
  @IsIn(EXPORT_REPORTS, { each: true })
  reports!: ExportReport[];

  @ApiProperty({
    description: 'First day, inclusive, in the profile timezone (YYYY-MM-DD)',
  })
  @Matches(YMD)
  from!: string;

  @ApiProperty({
    description: 'Last day, inclusive, in the profile timezone (YYYY-MM-DD)',
  })
  @Matches(YMD)
  to!: string;
}
