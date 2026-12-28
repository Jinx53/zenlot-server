import { Body, Controller, Get, Header, Put, Request } from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { MarketingConsentService } from './marketing-consent.service';
import { UpdateMarketingConsentDto } from './update-marketing-consent.dto';

@ApiTags('Marketing preferences')
@ApiSecurity('access-token')
@Controller('marketing/preferences')
export class MarketingController {
  constructor(private readonly consent: MarketingConsentService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  get(@Request() request: AuthenticatedRequest) {
    return this.consent.get(request.user.id);
  }

  @Put()
  @Header('Cache-Control', 'private, no-store')
  update(
    @Request() request: AuthenticatedRequest,
    @Body() dto: UpdateMarketingConsentDto,
  ) {
    return this.consent.update(request.user.id, dto);
  }
}
