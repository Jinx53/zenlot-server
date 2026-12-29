import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import {
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { Public } from '../custom_decorator/public.decorator';
import { EmailService } from '../email/email.service';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import { CreateReportExportDto } from './dto/export.dto';
import { pageLanguage, renderExportPage } from './export-pages';
import { ExportService } from './export.service';

/**
 * Excel report export API, v1 (SCRUM-101). The owner is always the signed-in
 * user, and the file only ever goes to that account's verified email.
 */
@ApiTags('export')
@ApiSecurity('access-token')
@Controller('export/v1')
export class ExportController {
  constructor(private readonly exports: ExportService) {}

  @Get('capabilities')
  @ApiOperation({ summary: 'Export availability, reports and limits' })
  capabilities() {
    return this.exports.capabilities();
  }

  @Post('reports')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Queue an Excel export; a 24-hour download link is emailed to the account address',
  })
  @ApiResponse({ status: 202, description: 'Queued.' })
  @ApiResponse({ status: 403, description: 'Email not verified.' })
  @ApiResponse({ status: 409, description: 'An export is already running.' })
  @ApiResponse({ status: 413, description: 'Over the row cap, with a fix.' })
  @ApiResponse({ status: 429, description: 'Too many exports this hour.' })
  create(@Req() req: AuthenticatedRequest, @Body() dto: CreateReportExportDto) {
    return this.exports.request(req.user.id, dto);
  }

  @Get('reports/latest')
  @ApiOperation({ summary: 'The newest export, if any' })
  async latest(@Req() req: AuthenticatedRequest) {
    return { export: await this.exports.latest(req.user.id) };
  }

  @Get('reports/:id')
  @ApiOperation({ summary: 'Status of one export' })
  status(
    @Req() req: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.exports.status(req.user.id, id);
  }
}

/**
 * Where the emailed link lands. A valid link redirects to a short-lived
 * storage URL; an expired or broken one shows a page with a way to request a
 * new export. Public by design: the signed link is the credential.
 */
@ApiTags('export')
@Public()
@Controller('export/v1')
export class ExportDownloadController {
  constructor(
    private readonly exports: ExportService,
    private readonly email: EmailService,
  ) {}

  @Get('download')
  @RouteConfig({ rateLimit: { max: 30, timeWindow: '15 minutes' } })
  @ApiOperation({ summary: 'Open an emailed export link' })
  async download(
    @Query('token') token: string | undefined,
    @Headers('accept-language') acceptLanguage: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const outcome = await this.exports.download(token);
    // The token is in the URL: keep it out of caches and referrers.
    void reply.header('Cache-Control', 'no-store');
    void reply.header('Referrer-Policy', 'no-referrer');
    if (outcome.kind === 'redirect') {
      return reply.redirect(outcome.url, 302);
    }
    if (outcome.kind === 'file') {
      void reply.header(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      void reply.header(
        'Content-Disposition',
        `attachment; filename="${outcome.filename}"`,
      );
      return reply.send(outcome.bytes);
    }
    const status =
      outcome.page === 'unavailable'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : outcome.page === 'expired'
          ? HttpStatus.GONE
          : HttpStatus.NOT_FOUND;
    void reply.header('Content-Type', 'text/html; charset=utf-8');
    return reply
      .status(status)
      .send(
        renderExportPage(
          outcome.page,
          pageLanguage(outcome.language, acceptLanguage),
          this.email.exportAppLink(),
        ),
      );
  }
}
