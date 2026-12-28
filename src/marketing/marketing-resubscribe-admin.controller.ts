import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { UserRole } from '../auth/roles.constants';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import {
  ResubscribeListDto,
  ResubscribeResolveDto,
} from './marketing-resubscribe.dto';
import { MarketingResubscribeService } from './marketing-resubscribe.service';

@ApiSecurity('access-token')
@ApiTags('Admin marketing review')
@Controller('admin/marketing/resubscribe-requests')
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN)
export class MarketingResubscribeAdminController {
  constructor(private readonly requests: MarketingResubscribeService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(
    @Query() dto: ResubscribeListDto,
    @Request() request: AuthenticatedRequest,
  ) {
    return this.requests.list(request.user, dto);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  resolve(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: ResubscribeResolveDto,
    @Request() request: AuthenticatedRequest,
  ) {
    return this.requests.resolve(request.user, id, dto);
  }
}
