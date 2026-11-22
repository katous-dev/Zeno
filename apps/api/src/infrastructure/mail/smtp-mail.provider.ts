import { randomBytes } from 'node:crypto';
import { Socket } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import type { MailProvider, SendMailParams } from './mail.interface';

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function normalizeCrLf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

function dotStuffBody(rawMime: string): string {
  return normalizeCrLf(rawMime)
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

@Injectable()
export class SmtpMailProvider implements MailProvider {
  private readonly host: string;
  private readonly port: number;
  private readonly from: string;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.host = env.SMTP_HOST;
    this.port = env.SMTP_PORT;
    this.from = env.MAIL_FROM;
  }

  async sendMail(params: SendMailParams): Promise<void> {
    const from = sanitizeHeaderValue(this.from);
    const to = sanitizeHeaderValue(params.to);
    const subject = sanitizeHeaderValue(params.subject);
    const boundary = `rustfs_${randomBytes(12).toString('hex')}`;
    const msgId = `<${randomBytes(12).toString('hex')}@rustfs.local>`;

    const rawMime = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: ${msgId}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      params.text,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      params.html,
      '',
      `--${boundary}--`,
    ].join('\r\n');

    const stuffedBody = dotStuffBody(rawMime);

    await this.executeSmtpSession(from, to, stuffedBody);
  }

  private executeSmtpSession(from: string, to: string, stuffedBody: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = new Socket();
      let settled = false;
      let buffer = '';
      let pendingReply:
        | {
            resolve: (reply: { code: number; line: string }) => void;
            reject: (err: Error) => void;
          }
        | undefined;
      const queuedReplies: Array<{ code: number; line: string }> = [];

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (pendingReply) {
          const waiter = pendingReply;
          pendingReply = undefined;
          waiter.reject(err);
        }
        socket.destroy();
        reject(err);
      };

      const dispatchReply = (code: number, line: string): void => {
        if (pendingReply) {
          const waiter = pendingReply;
          pendingReply = undefined;
          waiter.resolve({ code, line });
        } else {
          queuedReplies.push({ code, line });
        }
      };

      const readReply = (): Promise<{ code: number; line: string }> => {
        const queued = queuedReplies.shift();
        if (queued) {
          return Promise.resolve(queued);
        }
        return new Promise((res, rej) => {
          pendingReply = { resolve: res, reject: rej };
        });
      };

      const sendCommand = async (
        command: string,
        expectedCodes: number[],
      ): Promise<{ code: number; line: string }> => {
        socket.write(`${command}\r\n`);
        const reply = await readReply();
        if (!expectedCodes.includes(reply.code)) {
          throw new Error(`SMTP command failed with ${reply.code}: ${reply.line}`);
        }
        return reply;
      };

      socket.setTimeout(10_000);
      socket.on('timeout', () => fail(new Error('SMTP connection timed out')));
      socket.on('error', (err) => fail(err));
      socket.on('close', () => {
        if (!settled) {
          fail(new Error('SMTP connection closed unexpectedly'));
        }
      });

      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, '');
          buffer = buffer.slice(newlineIdx + 1);
          const finalMatch = /^(\d{3}) (.*)$/.exec(rawLine);
          if (finalMatch?.[1]) {
            dispatchReply(Number(finalMatch[1]), rawLine);
          }
          newlineIdx = buffer.indexOf('\n');
        }
      });

      socket.connect(this.port, this.host, () => {
        void (async () => {
          try {
            const greeting = await readReply();
            if (greeting.code !== 220) {
              throw new Error(`Unexpected SMTP greeting ${greeting.code}: ${greeting.line}`);
            }

            await sendCommand('EHLO localhost', [250]);
            await sendCommand(`MAIL FROM:<${from}>`, [250]);
            await sendCommand(`RCPT TO:<${to}>`, [250, 251]);
            await sendCommand('DATA', [354]);

            socket.write(`${stuffedBody}\r\n.\r\n`);
            const dataReply = await readReply();
            if (dataReply.code !== 250) {
              throw new Error(`SMTP DATA rejected with ${dataReply.code}: ${dataReply.line}`);
            }

            settled = true;
            socket.write('QUIT\r\n', () => {
              socket.end();
              resolve();
            });
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });
    });
  }
}
