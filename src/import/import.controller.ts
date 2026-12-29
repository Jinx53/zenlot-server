import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../custom_decorator/public.decorator';
import { AuthenticatedRequest } from '../user/interfaces/authenticated-request.interface';
import {
  ExchangeCodeDto,
  ExpectedVersionDto,
  ListItemsQueryDto,
  ListReceiptsQueryDto,
  ReviewImportDto,
  WebSignInDto,
} from './dto/import.dto';
import { ImportError } from './import.constants';
import { ImportService, UploadedReport } from './import.service';
import { ImportUndoService } from './undo.service';
import { ImportAuthGuard, readCookie } from './web/import-auth.guard';
import {
  IMPORT_SESSION_COOKIE,
  ImportWebSessionService,
} from './web/web-session.service';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

// Per IP, on top of the global limit: a password guess and a code guess are
// both cheap to send.
const WEB_SIGNIN_RATE_LIMIT = { max: 8, timeWindow: '15 minutes' };
const WEB_EXCHANGE_RATE_LIMIT = { max: 30, timeWindow: '15 minutes' };

function requireKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_KEY.test(key)) {
    throw new ImportError(HttpStatus.BAD_REQUEST, 'idempotency_key_required');
  }
  return key;
}

interface MultipartFile {
  file: AsyncIterable<Buffer> & { truncated: boolean };
  fields: Record<string, { value?: unknown } | undefined>;
}

/**
 * MetaTrader 4 historical import API, v1 (TRD §10). Versioned separately
 * from the legacy trade API. The owner is always the signed-in user; no
 * route accepts a user id from the payload.
 */
@ApiTags('import')
@Public()
@UseGuards(ImportAuthGuard)
@Controller('import/v1')
export class ImportController {
  constructor(
    private readonly imports: ImportService,
    private readonly undo: ImportUndoService,
  ) {}

  @Get('capabilities')
  @ApiOperation({ summary: 'Import availability, formats and limits' })
  capabilities() {
    return this.imports.capabilities();
  }

  @Post('sessions')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Upload one MT4 history report (multipart, field "file")',
  })
  async createSession(
    @Req() req: FastifyRequest & AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = requireKey(idempotencyKey);
    const multipartReq = req as unknown as {
      isMultipart(): boolean;
      file(opts?: unknown): Promise<MultipartFile | undefined>;
    };
    if (!multipartReq.isMultipart?.()) {
      throw new ImportError(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'multipart_required',
      );
    }
    const part = await multipartReq.file();
    if (!part) throw new ImportError(HttpStatus.BAD_REQUEST, 'file_required');
    const surfaceRaw = part.fields.surface?.value;
    const surface = surfaceRaw === 'web' ? 'web' : 'app';
    let cached: UploadedReport | null = null;
    const read = async (): Promise<UploadedReport> => {
      if (cached) return cached;
      const chunks: Buffer[] = [];
      for await (const chunk of part.file) chunks.push(chunk);
      cached = { bytes: Buffer.concat(chunks), truncated: part.file.truncated };
      return cached;
    };
    try {
      return await this.imports.createSession(req.user.id, {
        surface,
        idempotencyKey: key,
        read,
      });
    } finally {
      // Always drain the stream so the connection can be reused.
      if (!cached) await read().catch(() => undefined);
    }
  }

  @Get('sessions/:id')
  getSession(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.getSession(req.user.id, id);
  }

  @Get('sessions/:id/items')
  listItems(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListItemsQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.listItems(req.user.id, id, query);
  }

  @Patch('sessions/:id/review')
  review(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewImportDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.review(req.user.id, id, dto);
  }

  @Post('sessions/:id/confirm')
  @HttpCode(HttpStatus.ACCEPTED)
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExpectedVersionDto,
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    requireKey(idempotencyKey);
    return this.imports.confirm(req.user.id, id, dto.expectedVersion);
  }

  @Post('sessions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.cancel(req.user.id, id);
  }

  @Get('receipts')
  listReceipts(
    @Query() query: ListReceiptsQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.listReceipts(req.user.id, query);
  }

  @Get('receipts/:id')
  getReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.imports.getSession(req.user.id, id);
  }

  @Post('receipts/:id/undo-preview')
  @HttpCode(HttpStatus.OK)
  undoPreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.undo.preview(req.user.id, id);
  }

  @Post('receipts/:id/undo')
  @HttpCode(HttpStatus.OK)
  undoReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExpectedVersionDto,
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    requireKey(idempotencyKey);
    return this.undo.undo(req.user.id, id, dto.expectedVersion);
  }
}

/** Web uploader sign-in: code from the app, exchanged once for a cookie. */
@ApiTags('import')
@Controller('import/v1/web-session')
export class ImportWebSessionController {
  constructor(private readonly sessions: ImportWebSessionService) {}

  @Post('code')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Single-use 60s code for opening the web uploader' })
  createCode(
    @Req() req: AuthenticatedRequest & { user: { authVersion?: number } },
  ) {
    return this.sessions.createCode(req.user.id, req.user.authVersion ?? 0);
  }

  @Public()
  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  @RouteConfig({ rateLimit: WEB_EXCHANGE_RATE_LIMIT })
  async exchange(
    @Body() dto: ExchangeCodeDto,
    @Headers('origin') origin: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const session = await this.sessions.exchange(dto.code, origin);
    void reply.header('Set-Cookie', this.sessions.cookie(session.token));
    void reply.header('Cache-Control', 'no-store');
    return {
      csrfToken: session.csrf,
      expiresInSeconds: session.expiresInSeconds,
    };
  }

  @Public()
  @Post('signin')
  @HttpCode(HttpStatus.OK)
  @RouteConfig({ rateLimit: WEB_SIGNIN_RATE_LIMIT })
  @ApiOperation({
    summary:
      'Direct visit: email and password for an import-only cookie (no app sign-out)',
  })
  async signIn(
    @Body() dto: WebSignInDto,
    @Headers('origin') origin: string | undefined,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const session = await this.sessions.signIn(dto.email, dto.password, {
      origin,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    void reply.header('Set-Cookie', this.sessions.cookie(session.token));
    void reply.header('Cache-Control', 'no-store');
    return {
      csrfToken: session.csrf,
      expiresInSeconds: session.expiresInSeconds,
    };
  }

  @Public()
  @Post('signout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Ends the caller’s uploader session; send its x-csrf-token so another tab’s session stays',
  })
  async signout(
    @Headers('cookie') cookie: string | undefined,
    @Headers('x-csrf-token') csrf: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.sessions.signOut(
      readCookie(cookie, IMPORT_SESSION_COOKIE),
      csrf,
    );
    if (result.clearCookie) {
      void reply.header('Set-Cookie', this.sessions.cookie(null));
    }
    void reply.header('Cache-Control', 'no-store');
    return { signedOut: result.signedOut };
  }
}
