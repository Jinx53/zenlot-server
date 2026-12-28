import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Request,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import {
  NeedsReflectionDto,
  TradeReflectionDto,
} from './dto/trade-reflection.dto';
import { TradeReflectionService } from './trade-reflection.service';

@ApiTags('Trade')
@ApiSecurity('access-token')
@Controller('trade')
export class TradeReflectionController {
  constructor(private readonly reflections: TradeReflectionService) {}

  @Get('needs-reflection')
  needsReflection(
    @Request() req: AuthenticatedRequest,
    @Query() dto: NeedsReflectionDto,
  ) {
    return this.reflections.needsReflection(req.user.id, dto);
  }

  @Put(':id/reflection')
  save(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TradeReflectionDto,
  ) {
    return this.reflections.save(req.user.id, id, dto);
  }
}
