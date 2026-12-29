import { randomBytes } from 'crypto';
import { Pool } from 'pg';
import { signInReservationSql } from '../src/import/web/web-session.service';

/**
 * The web uploader's per-email reservation against real PostgreSQL
 * (SCRUM-103): parallel attempts on separate connections each get their own
 * number, so no more than the limit reach the password check.
 */
const databaseUrl = process.env.IMPORT_THROTTLE_TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const WINDOW_MS = 15 * 60_000;

describeWithDatabase('Web sign-in reservation (PostgreSQL)', () => {
  const schema = `import_throttle_${randomBytes(8).toString('hex')}`;
  let pool: Pool;

  const reserve = async (key: string) => {
    const query = signInReservationSql(key, WINDOW_MS);
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}"`);
      const { rows } = await client.query<{ attempts: number }>(
        query.text,
        query.values,
      );
      return rows[0].attempts;
    } finally {
      client.release();
    }
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 12 });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // Same table as prisma/migrations/20261229100000_import_web_session.
    await pool.query(`
      CREATE TABLE "${schema}"."importWebSignInThrottle" (
        "key" TEXT NOT NULL PRIMARY KEY,
        "windowStart" TIMESTAMP(3) NOT NULL,
        "attempts" INTEGER NOT NULL
      )
    `);
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool.end();
  });

  it('numbers 12 parallel attempts 1 to 12, so only 5 are allowed', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => reserve('web-signin:parallel')),
    );
    expect([...results].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    expect(results.filter((n) => n <= 5)).toHaveLength(5);
  });

  it('starts a new window once the old one is over, per key', async () => {
    await reserve('web-signin:window');
    await reserve('web-signin:window');
    expect(await reserve('web-signin:other')).toBe(1);
    await pool.query(
      `UPDATE "${schema}"."importWebSignInThrottle"
       SET "windowStart" = "windowStart" - interval '16 minutes'
       WHERE "key" = 'web-signin:window'`,
    );
    expect(await reserve('web-signin:window')).toBe(1);
    expect(await reserve('web-signin:window')).toBe(2);
  });
});
