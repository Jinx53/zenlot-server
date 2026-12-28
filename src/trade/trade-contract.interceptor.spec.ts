import { ConflictException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { TradeContractInterceptor } from './trade-contract.interceptor';

const ctx = (headers: Record<string, string>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as never;

describe('TradeContractInterceptor (SCRUM-94 legacy view)', () => {
  const interceptor = new TradeContractInterceptor();
  const manual = { id: 'm', source: 'manual' };
  const linked = { id: 'l', source: 'manual', brokerExecutionKey: 'mt4:1' };
  const imported = { id: 'i', source: 'file_import' };

  it('leaves imported trades out of lists for released builds', async () => {
    const out = await lastValueFrom(
      interceptor.intercept(ctx({}), {
        handle: () => of([manual, linked, imported]),
      }),
    );
    expect(out).toEqual([manual, linked]);
  });

  it('refuses a single imported trade with an upgrade code', async () => {
    await expect(
      lastValueFrom(
        interceptor.intercept(ctx({}), { handle: () => of(imported) }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('returns everything to clients on contract 2', async () => {
    const out = await lastValueFrom(
      interceptor.intercept(ctx({ 'x-zenlot-trade-contract': '2' }), {
        handle: () => of([manual, imported]),
      }),
    );
    expect(out).toEqual([manual, imported]);
  });
});
