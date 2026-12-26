import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../../prisma/generated/prisma/client';
import { buildRedisOptions } from '../config/redis.config';
import {
  applyTagDelta,
  EMOTIONS,
  normalizeTag,
  RULES,
  SUGGESTED,
} from './tag-values';

export const TAG_LIBRARY_TTL = 48 * 60 * 60;
export const TAG_LIBRARY_CAP = 200;

@Injectable()
export class TagLibraryService implements OnModuleDestroy {
  private readonly logger = new Logger(TagLibraryService.name);
  private readonly redis?: Redis;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    if (config.get<string>('REDIS_HOST')) {
      this.redis = new Redis({
        ...buildRedisOptions(config),
        connectionName: 'zenlot:tag-library',
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        commandTimeout: 1000,
      });
      // No user tag contents in logs.
      this.redis.on('error', () => this.logger.debug('Tag cache unavailable'));
    }
  }

  onModuleDestroy() {
    this.redis?.disconnect();
  }

  private key(userId: string) {
    return 'tag-library:' + userId;
  }

  /** A shared transaction-scoped advisory lock serializes tag writers and
   * cache rebuilds across server instances without locking account balances. */
  private async lock(tx: Prisma.TransactionClient, userId: string) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${this.key(userId)}, 0))::text`;
  }

  private async accountRevision(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<number | null> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { tagLibraryRevision: { select: { revision: true } } },
    });
    return user ? (user.tagLibraryRevision?.revision ?? 0) : null;
  }

  private async query(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<string[]> {
    // Count each distinct tag once per trade/journal, resolve ties by recent
    // use (resource updatedAt) then stable lexical ordering.
    const rows = await tx.$queryRaw<{ tag: string }[]>`
      SELECT tag FROM (
        SELECT DISTINCT t.id, 'trade' AS kind, t."updatedAt", unnest(t.tags) AS tag FROM "trade" t WHERE t."userId" = ${userId}
        UNION ALL
        SELECT DISTINCT j.id, 'journal' AS kind, j."updatedAt", unnest(j.tags) AS tag FROM "journal" j WHERE j."userId" = ${userId}
      ) used
      WHERE length(btrim(tag)) > 0
      GROUP BY tag ORDER BY count(*) DESC, max("updatedAt") DESC, tag COLLATE "C" ASC LIMIT ${TAG_LIBRARY_CAP}`;
    return rows.map(({ tag }) => tag);
  }

  private async readCache(
    userId: string,
    revision: number,
  ): Promise<string[] | null> {
    try {
      const raw = await this.redis?.get(this.key(userId));
      if (!raw) return null;
      const entry = JSON.parse(raw) as { revision?: unknown; tags?: unknown };
      if (entry.revision !== revision) return null;
      const list = entry.tags;
      if (
        !Array.isArray(list) ||
        list.length > TAG_LIBRARY_CAP ||
        !list.every((v) => typeof v === 'string')
      )
        return null;
      return list;
    } catch {
      return null;
    }
  }

  private async writeCache(userId: string, revision: number, tags: string[]) {
    try {
      await this.redis?.set(
        this.key(userId),
        JSON.stringify({ revision, tags }),
        'EX',
        TAG_LIBRARY_TTL,
      );
    } catch {
      /* Postgres remains the source of truth. */
    }
  }

  private async clearCache(userId: string) {
    try {
      await this.redis?.del(this.key(userId));
    } catch {
      /* Redis outage: no data is served to a deleted account. */
    }
  }

  async get(userId: string) {
    const yourTags = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      const revision = await this.accountRevision(tx, userId);
      if (revision === null) {
        await this.clearCache(userId);
        throw new NotFoundException('User not found');
      }
      const cached = await this.readCache(userId, revision);
      if (cached !== null) return cached;
      const tags = await this.query(tx, userId);
      await this.writeCache(userId, revision, tags);
      return tags;
    });
    return { emotions: EMOTIONS, rules: RULES, suggested: SUGGESTED, yourTags };
  }

  /** Check actual database use; a tag outside the capped library is NOT new. */
  private async used(
    tx: Prisma.TransactionClient,
    userId: string,
    candidates: string[],
  ): Promise<Set<string>> {
    if (!candidates.length) return new Set();
    const rows = await tx.$queryRaw<{ tag: string }[]>`
      SELECT DISTINCT tag FROM (
        SELECT unnest(tags) AS tag FROM "trade" WHERE "userId" = ${userId}
        UNION ALL
        SELECT unnest(tags) AS tag FROM "journal" WHERE "userId" = ${userId}
      ) used WHERE tag IN (${Prisma.join(candidates)})`;
    return new Set(rows.map(({ tag }) => tag));
  }

  /**
   * Mutate with one DB transaction. Only actual first use in the committed
   * transaction rebuilds the cache. Journal/table writes use the same tx and
   * their existing compare-and-swap revision. Never fail a successful write
   * merely because cache refresh failed.
   */
  async mutate<T>(
    userId: string,
    candidates: string[],
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    // Only new valid normalized values can enter the library: malformed
    // legacy labels can be retained or removed but never introduced. A
    // request with >20 distinct normalized candidates cannot introduce a
    // first use successfully (over-cap arrays may only retain old values).
    const normalized = [
      ...new Set(
        candidates.flatMap((tag) => {
          try {
            return [normalizeTag(tag)];
          } catch {
            return [];
          }
        }),
      ),
    ];
    const names = normalized.length <= 20 ? normalized : [];
    const { result, firstUse } = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, userId);
      // Follow the user->trade lock order used by risk settlement and
      // account deletion. A concurrent hard delete can't strand cache data.
      const [owner] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "user" WHERE id = ${userId} FOR NO KEY UPDATE`;
      if (!owner) throw new NotFoundException('User not found');
      const revision = (await this.accountRevision(tx, userId))!;
      const usedBefore = await this.used(tx, userId, names);
      // A stale suggestion still in an unexpired cache is deliberately reuse,
      // even when its last source was deleted. Also honor actual database
      // usage outside the capped 200-item library.
      const cached = await this.readCache(userId, revision);
      for (const tag of cached ?? []) usedBefore.add(tag);
      const result = await write(tx);
      const notUsed = names.filter((tag) => !usedBefore.has(tag));
      const usedAfter = await this.used(tx, userId, notUsed);
      if (usedAfter.size) {
        // A Redis outage cannot leave a stale cache valid on recovery. Only
        // first use increments durable metadata; reuse/removal never does.
        await tx.tagLibraryRevision.upsert({
          where: { userId },
          create: { userId, revision: 1 },
          update: { revision: { increment: 1 } },
        });
      }
      return { result, firstUse: usedAfter.size > 0 };
    });
    if (firstUse) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.lock(tx, userId);
          const revision = await this.accountRevision(tx, userId);
          if (revision === null) return this.clearCache(userId);
          if ((await this.readCache(userId, revision)) !== null) return;
          await this.writeCache(userId, revision, await this.query(tx, userId));
        });
      } catch {
        this.logger.warn('Tag cache refresh failed after save');
        // Best effort invalidate; the next read rebuilds from DB.
        await this.clearCache(userId);
      }
    }
    return result;
  }

  async deleteAccount(userId: string) {
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.lock(tx, userId);
        await this.clearCache(userId);
      });
    } catch {
      await this.clearCache(userId);
    }
  }

  /** Search tag labels independently of library cache. New and legacy labels
   * stay searchable, including mixed-case custom emotions. Exact matching
   * follows the existing tag filter (case-insensitive for text search only). */
  async searchIds(userId: string, terms: string[]) {
    const keys = [
      ...new Set(
        terms.flatMap((term) => {
          const value = term.trim().toLowerCase();
          return value ? [value, 'emotion:custom:' + value] : [];
        }),
      ),
    ];
    if (!keys.length) return { trades: [], journals: [] };
    const rows = await this.prisma.$queryRaw<{ id: string; kind: string }[]>`
      SELECT t.id, 'trade' AS kind FROM "trade" t
      WHERE t."userId" = ${userId} AND EXISTS (SELECT 1 FROM unnest(t.tags) AS tag WHERE lower(tag) IN (${Prisma.join(keys)}))
      UNION ALL
      SELECT j.id, 'journal' AS kind FROM "journal" j
      WHERE j."userId" = ${userId} AND EXISTS (SELECT 1 FROM unnest(j.tags) AS tag WHERE lower(tag) IN (${Prisma.join(keys)}))`;
    return {
      trades: rows.filter((row) => row.kind === 'trade').map((row) => row.id),
      journals: rows
        .filter((row) => row.kind === 'journal')
        .map((row) => row.id),
    };
  }

  async updateTrade(
    userId: string,
    id: string,
    add: string[],
    remove: string[],
  ) {
    return this.mutate(userId, add, async (tx) => {
      const [row] = await tx.$queryRaw<{ tags: string[] }[]>`
        SELECT tags FROM "trade" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
      if (!row) throw new NotFoundException('Trade not found');
      // Applying intent to the latest locked row prevents stale clients from
      // reviving removed tags or overwriting concurrent additions.
      const tags = applyTagDelta(row.tags, add, remove);
      if (
        tags.length === row.tags.length &&
        tags.every((v, i) => v === row.tags[i])
      )
        return { id, tags };
      return tx.trade.update({
        where: { id, userId },
        data: { tags },
        select: { id: true, tags: true },
      });
    });
  }
}
