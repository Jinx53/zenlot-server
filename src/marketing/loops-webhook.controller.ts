import {
  Controller,
  HttpCode,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyRequest } from 'fastify';
import { Public } from '../custom_decorator/public.decorator';
import { marketingWebhookConfig } from './marketing-config';
import { verifyLoopsWebhook } from './loops-webhook-signature';
import { LoopsWebhookService } from './loops-webhook.service';

@Controller('marketing/webhooks/loops')
export class LoopsWebhookController {
  constructor(
    private readonly config: ConfigService,
    private readonly webhooks: LoopsWebhookService,
  ) {}

  // Public to the provider, but every request requires valid signature over
  // the exact raw body; ordinary app credentials do not authorize this route.
  @Public()
  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<FastifyRequest>) {
    const config = marketingWebhookConfig(this.config);
    if (!config) throw new ServiceUnavailableException('Webhook unavailable');
    const event = verifyLoopsWebhook(
      request.headers,
      request.rawBody,
      config.key,
    );
    await this.webhooks.process(config, event);
    return { ok: true };
  }
}
