import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { UserRole } from '../../auth/roles.constants';
import { AuthenticatedRequest } from '../../user/interfaces/authenticated-request.interface';
import {
  BroadcastConfirmDto,
  BroadcastEnvironmentDto,
  BroadcastPreviewDto,
} from './broadcast.dto';
import { BroadcastService } from './broadcast.service';

@ApiTags('Admin service announcements')
@ApiSecurity('access-token')
@Controller('admin/broadcasts')
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN)
export class BroadcastController {
  constructor(private readonly service: BroadcastService) {}

  @Get('capabilities')
  capabilities(
    @Query() query: BroadcastEnvironmentDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.capabilities(req.user, query.environment);
  }

  @Get()
  list(
    @Query() query: BroadcastEnvironmentDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.list(req.user, query.environment);
  }

  @Post('preview')
  preview(
    @Body() dto: BroadcastPreviewDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.preview(req.user, dto);
  }

  @Post(':id/confirm')
  @HttpCode(200)
  confirm(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: BroadcastConfirmDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.confirm(req.user, id, dto, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: BroadcastEnvironmentDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return this.service.cancel(req.user, id, dto.environment, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }
}
