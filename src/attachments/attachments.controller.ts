import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { AttachmentOwnerDto, AttachmentUploadDto } from './attachment.dto';
import { AttachmentsService } from './attachments.service';

@ApiTags('Attachments')
@ApiSecurity('access-token')
@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly service: AttachmentsService) {}

  @Post('upload-url')
  uploadUrl(
    @Body() dto: AttachmentUploadDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.uploadUrl(req.user.id, dto);
  }

  @Post(':id/complete')
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AttachmentOwnerDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.complete(req.user.id, id, dto);
  }

  @Get()
  list(@Query() dto: AttachmentOwnerDto, @Request() req: AuthenticatedRequest) {
    return this.service.list(req.user.id, dto);
  }

  @Get(':id/download')
  download(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.download(req.user.id, id);
  }

  @Delete(':id')
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.remove(req.user.id, id);
  }
}
