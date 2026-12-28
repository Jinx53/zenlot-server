import { Injectable } from '@nestjs/common';
import { MarketingConfig } from './marketing-config';

export interface LoopsContact {
  id: string;
  email: string;
  userId: string | null;
  subscribed: boolean;
  mailingLists: Record<string, boolean>;
}

export class LoopsContactError extends Error {
  constructor(readonly status: number) {
    // Responses can contain email and provider internals. Never log them.
    super('Marketing provider request failed');
  }
}

function isContact(value: unknown): value is LoopsContact {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<LoopsContact>;
  return (
    typeof c.id === 'string' &&
    typeof c.email === 'string' &&
    (typeof c.userId === 'string' || c.userId === null) &&
    typeof c.subscribed === 'boolean' &&
    !!c.mailingLists &&
    typeof c.mailingLists === 'object' &&
    Object.values(c.mailingLists).every((v) => typeof v === 'boolean')
  );
}

/** Exact HTTP payload control (no SDK automatic write retries or upsert).
 * Only contact endpoints, no email/event APIs. Avoid logging any body or URL.
 */
@Injectable()
export class LoopsContactClient {
  private async request(
    config: MarketingConfig,
    path: string,
    method: 'GET' | 'POST' | 'PUT',
    body?: object,
  ): Promise<unknown> {
    let response: Response;
    try {
      if (
        config.testMode &&
        (config.environment !== 'staging' ||
          config.apiKey !== 'synthetic-test-only')
      )
        throw new LoopsContactError(0);
      const origin = config.testMode
        ? 'http://zenlot-loops-mock:8787'
        : 'https://app.loops.so';
      response = await fetch(`${origin}/api/v1/contacts/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(4000),
        redirect: 'error',
      });
    } catch {
      throw new LoopsContactError(0);
    }
    if (!response.ok) throw new LoopsContactError(response.status);
    try {
      return await response.json();
    } catch {
      throw new LoopsContactError(0);
    }
  }

  async find(
    config: MarketingConfig,
    key: 'userId' | 'email',
    value: string,
  ): Promise<LoopsContact | null> {
    const result = await this.request(
      config,
      `find?${new URLSearchParams({ [key]: value })}`,
      'GET',
    );
    if (!Array.isArray(result) || result.length > 1)
      throw new LoopsContactError(0);
    if (!result.length) return null;
    if (!isContact(result[0])) throw new LoopsContactError(0);
    return result[0];
  }

  private async mutation(
    config: MarketingConfig,
    path: string,
    method: 'POST' | 'PUT',
    body: object,
  ): Promise<void> {
    const result = await this.request(config, path, method, body);
    if (
      !result ||
      typeof result !== 'object' ||
      !('success' in result) ||
      result.success !== true
    )
      throw new LoopsContactError(0);
  }

  async create(
    config: MarketingConfig,
    userId: string,
    email: string,
    product: boolean,
    tips: boolean,
  ): Promise<void> {
    if (!product && !tips) throw new LoopsContactError(0);
    await this.mutation(config, 'create', 'POST', {
      userId,
      email,
      subscribed: true, // first explicit consent only; create rejects duplicates
      mailingLists: {
        [config.productList]: product,
        [config.tipsList]: tips,
      },
    });
  }

  async removeChoices(
    config: MarketingConfig,
    userId: string,
    product: boolean,
    tips: boolean,
    unsubscribeAll: boolean,
  ): Promise<void> {
    const mailingLists: Record<string, false> = {};
    if (product) mailingLists[config.productList] = false;
    if (tips) mailingLists[config.tipsList] = false;
    // Never send subscribed:true, mailingLists:true, or an email in an update.
    // A missing userId cannot be used to attach a different contact by email.
    await this.mutation(config, 'update', 'PUT', {
      userId,
      ...(unsubscribeAll ? { subscribed: false } : {}),
      mailingLists,
    });
  }

  async delete(config: MarketingConfig, userId: string): Promise<void> {
    await this.mutation(config, 'delete', 'POST', { userId });
  }
}
