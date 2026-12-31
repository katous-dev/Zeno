export const MAIL_PROVIDER = Symbol('MAIL_PROVIDER');

export interface SendMailParams {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface MailProvider {
  sendMail(params: SendMailParams): Promise<void>;
}
