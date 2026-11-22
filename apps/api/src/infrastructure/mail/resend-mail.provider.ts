import { Inject, Injectable } from '@nestjs/common';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import type { MailProvider, SendMailParams } from './mail.interface';

@Injectable()
export class ResendMailProvider implements MailProvider {
  private readonly apiKey: string;
  private readonly from: string;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.apiKey = env.RESEND_API_KEY;
    this.from = env.MAIL_FROM;
  }

  async sendMail(params: SendMailParams): Promise<void> {
    if (!this.apiKey) {
      throw new Error('RESEND_API_KEY is not configured');
    }

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Resend API responded with status ${response.status}: ${text}`);
    }
  }
}
