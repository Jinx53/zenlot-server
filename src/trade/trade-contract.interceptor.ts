import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';

/** Clients that understand imported (nullable-plan) trades send this header. */
export const TRADE_CONTRACT_HEADER = 'x-zenlot-trade-contract';
export const IMPORTED_TRADE_CONTRACT = 2;

export const supportsImportedTrades = (
  headers: Record<string, string | string[] | undefined>,
): boolean => {
  const raw = headers[TRADE_CONTRACT_HEADER];
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(value) && value >= IMPORTED_TRADE_CONTRACT;
};

const isImported = (value: unknown): boolean =>
  !!value &&
  typeof value === 'object' &&
  (value as { source?: unknown }).source !== undefined &&
  (value as { source?: unknown }).source !== 'manual';

/**
 * Legacy compatibility view (TRD §11). Released app builds expect every trade
 * to carry a full trade plan, so trades created by an MT4 import are left out
 * of their responses instead of sent with fabricated zeros; a direct request
 * for one gets an explicit upgrade-required error. Manual trades, including
 * ones linked to a broker execution, are returned as before.
 */
@Injectable()
export class TradeContractInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();
    if (supportsImportedTrades(req.headers)) return next.handle();
    return next.handle().pipe(
      map((body: unknown) => {
        if (Array.isArray(body)) return body.filter((t) => !isImported(t));
        if (isImported(body)) {
          throw new ConflictException({
            code: 'TRADE_CONTRACT_UPGRADE_REQUIRED',
            message: 'Update Zenlot to see trades imported from MetaTrader.',
          });
        }
        return body;
      }),
    );
  }
}
