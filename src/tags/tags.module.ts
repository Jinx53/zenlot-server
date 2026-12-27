import {
  Global,
  Module,
  Controller,
  Get,
  Request,
  Put,
  Body,
  Param,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { TagDeltaDto } from './tag-delta.dto';
import { TagLibraryService } from './tag-library.service';

@ApiTags('Tags')
@ApiSecurity('access-token')
@Controller()
export class TagsController {
  constructor(private readonly tags: TagLibraryService) {}
  @Get('tags')
  get(@Request() req: AuthenticatedRequest) {
    return this.tags.get(req.user.id);
  }
  @Put('trade/:id/tags')
  update(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TagDeltaDto,
  ) {
    return this.tags.updateTrade(
      req.user.id,
      id,
      dto.addTags ?? [],
      dto.removeTags ?? [],
    );
  }
}
@Global()
@Module({
  controllers: [TagsController],
  providers: [TagLibraryService],
  exports: [TagLibraryService],
})
export class TagsModule {}
