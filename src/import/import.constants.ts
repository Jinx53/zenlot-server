import { HttpException, HttpStatus } from '@nestjs/common';

export const IMPORT_QUEUE = 'trade-import';
export const IMPORT_PARSE_JOB = 'parse';
export const IMPORT_COMMIT_JOB = 'commit';
export const IMPORT_DISPATCH_JOB = 'dispatch';
export const IMPORT_CLEANUP_JOB = 'cleanup';

/** BullMQ rejects ':' in custom job ids, so receipt jobs use '__'. */
export const importJobId = (receiptId: string, job: string) =>
  `${receiptId}__${job}`;

export const RECEIPT_STATUS = {
  uploading: 'UPLOADING',
  queued: 'QUEUED',
  parsing: 'PARSING',
  previewReady: 'PREVIEW_READY',
  confirming: 'CONFIRMING',
  importing: 'IMPORTING',
  completed: 'COMPLETED',
  completedWithReview: 'COMPLETED_WITH_REVIEW',
  failedRetryable: 'FAILED_RETRYABLE',
  failedTerminal: 'FAILED_TERMINAL',
  expired: 'EXPIRED',
  cancelled: 'CANCELLED',
  undoing: 'UNDOING',
  undone: 'UNDONE',
  partiallyUndone: 'PARTIALLY_UNDONE',
} as const;

const S = RECEIPT_STATUS;
/** Receipts that hold the user's single active import slot. */
export const ACTIVE_STATUSES = [
  S.uploading,
  S.queued,
  S.parsing,
  S.confirming,
  S.importing,
  S.undoing,
];
/** Receipts whose preview can still be reviewed and confirmed. */
export const REVIEWABLE_STATUSES = [S.previewReady, S.completedWithReview];
export const UNDOABLE_STATUSES = [
  S.completed,
  S.completedWithReview,
  S.partiallyUndone,
];

/** Trade rows written by an import (TRD §5.1). */
export const IMPORTED_SOURCE = 'file_import';

/** Stable, machine-readable error (TRD §10); clients localize by code. */
export class ImportError extends HttpException {
  constructor(
    status: HttpStatus,
    code: string,
    extra: Record<string, unknown> = {},
  ) {
    super({ statusCode: status, code, ...extra }, status);
  }
}
