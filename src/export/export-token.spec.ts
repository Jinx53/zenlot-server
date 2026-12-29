import { signExportToken, verifyExportToken } from './export-token';

const SECRET = 'x'.repeat(40);
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('export link token', () => {
  const expiresAt = new Date('2027-01-02T10:00:00Z');
  const now = Date.parse('2027-01-01T12:00:00Z');

  it('accepts a link it signed, before expiry', () => {
    const token = signExportToken(SECRET, ID, expiresAt);
    expect(verifyExportToken(SECRET, token, now)).toEqual({
      ok: true,
      exportId: ID,
      expiresAt,
    });
  });

  it('reports an expired link with its export id', () => {
    const token = signExportToken(SECRET, ID, expiresAt);
    expect(verifyExportToken(SECRET, token, expiresAt.getTime() + 1)).toEqual({
      ok: false,
      reason: 'expired',
      exportId: ID,
    });
  });

  it('refuses a link whose expiry was pushed back', () => {
    const [id, , mac] = signExportToken(SECRET, ID, expiresAt).split('.');
    const forged = `${id}.${expiresAt.getTime() + 86_400_000}.${mac}`;
    expect(verifyExportToken(SECRET, forged, now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('refuses another export id, another secret and junk', () => {
    const token = signExportToken(SECRET, ID, expiresAt);
    const other = token.replace(ID, '1f8fad5b-d9cb-469f-a165-70867728950e');
    expect(verifyExportToken(SECRET, other, now).ok).toBe(false);
    expect(verifyExportToken('y'.repeat(40), token, now).ok).toBe(false);
    for (const junk of [undefined, '', 'a.b', 'a.b.c.d', `${ID}.abc.x`]) {
      expect(verifyExportToken(SECRET, junk, now)).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
  });
});
