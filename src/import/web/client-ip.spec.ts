import { importClientIp } from './client-ip';

const req = (
  headers: Record<string, string | string[]>,
  remote = '10.0.0.2',
) => ({
  headers,
  socket: { remoteAddress: remote },
});

describe('importClientIp (SCRUM-103)', () => {
  it('uses the proxy-set X-Real-IP and ignores X-Forwarded-For', () => {
    expect(
      importClientIp(
        req({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' }),
      ),
    ).toBe('203.0.113.7');
  });

  it.each([
    [{}],
    [{ 'x-real-ip': '' }],
    [{ 'x-real-ip': 'not-an-ip' }],
    [{ 'x-real-ip': '203.0.113.7, 1.2.3.4' }],
    [{ 'x-real-ip': ['203.0.113.7', '1.2.3.4'] }],
  ])('falls back to the TCP peer for %o', (headers) => {
    expect(importClientIp(req(headers))).toBe('10.0.0.2');
  });

  it('can read another header, or only the socket', () => {
    expect(
      importClientIp(
        req({ 'cf-connecting-ip': '2001:db8::1' }),
        'cf-connecting-ip',
      ),
    ).toBe('2001:db8::1');
    expect(importClientIp(req({ 'x-real-ip': '203.0.113.7' }), 'socket')).toBe(
      '10.0.0.2',
    );
  });
});
