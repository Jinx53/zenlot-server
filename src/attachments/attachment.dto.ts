import { IsIn, IsInt, IsOptional, IsString, IsUUID } from 'class-validator';

export class AttachmentUploadDto {
  @IsUUID()
  id: string;

  @IsString()
  filename: string;

  @IsString()
  contentType: string;

  @IsInt()
  byteSize: number;
}

export class AttachmentOwnerDto {
  @IsOptional()
  @IsUUID()
  tradeId?: string;

  @IsOptional()
  @IsUUID()
  journalId?: string;
}

export class TradeDeleteDto {
  @IsOptional()
  @IsIn(['keep_note', 'delete_everything'])
  journalDisposition?: 'keep_note' | 'delete_everything';

  @IsOptional()
  @IsIn(['false'])
  expectedHasJournal?: 'false';
}
