import { Injectable } from '@nestjs/common';

// Zenlot's projects use Mixpanel's US data residency.
const BASE_URL = 'https://mixpanel.com/api/app/data-deletions/v3.0/';
const TIMEOUT_MS = 15_000;

export interface MixpanelProjectAccess {
  /** The project's own token, which selects the project. */
  projectToken: string;
  /** The personal data deletion (GDPR) token, which expires after a year. */
  deletionToken: string;
}

export class MixpanelDeletionError extends Error {
  /** `status` is 0 when there was no usable answer. */
  constructor(readonly status: number) {
    // Answers can name the account and the requesting person. Never log them.
    super(`Mixpanel deletion request failed (${status || 'no answer'})`);
  }

  get isAccessRejected() {
    return this.status === 401 || this.status === 403;
  }

  get isRateLimited() {
    return this.status === 429;
  }
}

/** https://docs.mixpanel.com/reference/gdpr-api */
@Injectable()
export class MixpanelDeletionClient {
  /** Asks for the deletion and returns Mixpanel's task ID. */
  async create(access: MixpanelProjectAccess, userId: string): Promise<string> {
    const { task_id: taskId } = await this.request(access, '', {
      method: 'POST',
      body: JSON.stringify({ distinct_ids: [userId], compliance_type: 'GDPR' }),
    });
    if (typeof taskId !== 'string' || !taskId)
      throw new MixpanelDeletionError(0);
    return taskId;
  }

  /** PENDING, STAGING, STARTED, SUCCESS, FAILURE, REVOKED, NOT_FOUND or UNKNOWN. */
  async status(
    access: MixpanelProjectAccess,
    trackingId: string,
  ): Promise<string> {
    const { status } = await this.request(
      access,
      encodeURIComponent(trackingId),
      { method: 'GET' },
    );
    if (typeof status !== 'string') throw new MixpanelDeletionError(0);
    return status;
  }

  private async request(
    { projectToken, deletionToken }: MixpanelProjectAccess,
    path: string,
    init: { method: 'GET' | 'POST'; body?: string },
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetch(
        `${BASE_URL}${path}?${new URLSearchParams({ token: projectToken })}`,
        {
          ...init,
          headers: {
            Authorization: `Bearer ${deletionToken}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'error',
        },
      );
    } catch {
      throw new MixpanelDeletionError(0);
    }
    if (!response.ok) throw new MixpanelDeletionError(response.status);
    const body = (await response.json().catch(() => null)) as {
      results?: unknown;
    } | null;
    if (!body?.results || typeof body.results !== 'object')
      throw new MixpanelDeletionError(0);
    return body.results as Record<string, unknown>;
  }
}
