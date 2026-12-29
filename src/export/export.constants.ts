import { HttpException, HttpStatus } from '@nestjs/common';

export const EXPORT_QUEUE = 'report-export';
export const EXPORT_GENERATE_JOB = 'generate';
export const EXPORT_EXPIRE_JOB = 'expire';
export const EXPORT_SWEEP_JOB = 'sweep';

/** BullMQ rejects ':' in custom job ids, so export jobs use '__'. */
export const exportJobId = (exportId: string, job: string) =>
  `${exportId}__${job}`;

/** The reports a trader can include; each becomes one sheet. */
export const EXPORT_REPORTS = [
  'trade_history',
  'journal',
  'calendar',
  'analytics',
] as const;
export type ExportReport = (typeof EXPORT_REPORTS)[number];

export const EXPORT_STATUS = {
  queued: 'QUEUED',
  generating: 'GENERATING',
  /** File stored and the email accepted by the provider. */
  sent: 'SENT',
  /** Too big once built: nothing stored, the trader is told how to shrink it. */
  tooLarge: 'TOO_LARGE',
  /** The file could not be built or stored. */
  failed: 'FAILED',
  /** File stored, but the email provider refused the message. */
  emailFailed: 'EMAIL_FAILED',
  /** Link and file past their 24 hours; the object is gone. */
  expired: 'EXPIRED',
} as const;
export type ExportStatus = (typeof EXPORT_STATUS)[keyof typeof EXPORT_STATUS];

/** Exports that hold the user's single in-flight slot. */
export const ACTIVE_EXPORT_STATUSES: ExportStatus[] = [
  EXPORT_STATUS.queued,
  EXPORT_STATUS.generating,
];

/**
 * Trade statuses that mean the trade is closed: manual closes record profit
 * or loss, the auto-close job records the level hit, and older rows use the
 * neutral `closed` (or `close`). Mirrors CLOSED_REFLECTION_STATUSES.
 */
export const CLOSED_TRADE_STATUSES = [
  'close',
  'closed',
  'closed_in_profit',
  'closed_in_loss',
  'reached_tp',
  'reached_sl',
];

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Stable, machine-readable error; clients localize by code. */
export class ExportError extends HttpException {
  constructor(
    status: HttpStatus,
    code: string,
    extra: Record<string, unknown> = {},
  ) {
    super({ statusCode: status, code, ...extra }, status);
  }
}
