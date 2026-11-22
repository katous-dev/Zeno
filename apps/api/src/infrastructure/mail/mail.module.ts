import { Global, Module } from '@nestjs/common';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { MAIL_PROVIDER, type MailProvider } from './mail.interface';
import { ResendMailProvider } from './resend-mail.provider';
import { SmtpMailProvider } from './smtp-mail.provider';

@Global()
@Module({
  providers: [
    SmtpMailProvider,
    ResendMailProvider,
    {
      provide: MAIL_PROVIDER,
      inject: [ENV_CONFIG, SmtpMailProvider, ResendMailProvider],
      useFactory: (
        env: EnvConfig,
        smtp: SmtpMailProvider,
        resend: ResendMailProvider,
      ): MailProvider => {
        return env.MAIL_PROVIDER === 'resend' ? resend : smtp;
      },
    },
  ],
  exports: [MAIL_PROVIDER],
})
export class MailModule {}
