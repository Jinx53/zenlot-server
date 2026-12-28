export type EmailMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  attachments?: EmailAttachment[];
  /** A durable caller recorded a single attempt; do not try another provider. */
  noFallback?: boolean;
};

export type EmailAttachment = {
  filename: string;
  content: string;
  contentType?: string;
  disposition?: 'attachment' | 'inline' | 'string';
  contentId?: string;
  encoding?: 'base64';
};

export interface EmailTransport {
  send(message: EmailMessage): Promise<void>;
}

export const EMAIL_TRANSPORT = Symbol('EMAIL_TRANSPORT');
