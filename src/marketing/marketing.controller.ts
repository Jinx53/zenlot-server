import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Put,
  Request,
} from '@nestjs/common';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { MarketingConsentService } from './marketing-consent.service';
import { UpdateMarketingConsentDto } from './update-marketing-consent.dto';
import { MarketingResubscribeService } from './marketing-resubscribe.service';
import { MarketingResubscribeDto } from './marketing-resubscribe.dto';

@ApiTags('Marketing preferences')
@ApiSecurity('access-token')
@Controller('marketing/preferences')
export class MarketingController {
  constructor(
    private readonly consent: MarketingConsentService,
    private readonly requests: MarketingResubscribeService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async get(@Request() request: AuthenticatedRequest) {
    return {
      ...(await this.consent.get(request.user.id)),
      ...(await this.requests.get(request.user.id)),
    };
  }

  @Put()
  @Header('Cache-Control', 'private, no-store')
  async update(
    @Request() request: AuthenticatedRequest,
    @Body() dto: UpdateMarketingConsentDto,
  ) {
    return {
      ...(await this.consent.update(request.user.id, dto)),
      ...(await this.requests.get(request.user.id)),
    };
  }
  @Post('resubscribe-requests')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  requestReview(
    @Request() request: AuthenticatedRequest,
    @Body() dto: MarketingResubscribeDto,
  ) {
    return this.requests.request(request.user.id, dto);
  }
}
