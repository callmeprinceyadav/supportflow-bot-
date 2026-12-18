import nodemailer from "nodemailer";
import type { ConnectionOptions } from "node:tls";
import type { Logger } from "pino";
import type { MailConfig } from "../config.ts";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  /** False when no SMTP server is configured: callers fall back to showing the link to an admin, or do nothing. */
  readonly enabled: boolean;
  /** Resolves when the SMTP server accepted the message; rejects on any failure. Never logs the body or the address. */
  send(message: MailMessage): Promise<void>;
}

export const disabledMailer: Mailer = { enabled: false, send: async () => { throw new Error("email is not configured"); } };

// One plain address: no spaces, quotes, commas, angle brackets or line breaks (so one recipient, never a list or an injected header).
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** Addresses we must never send to: website-widget guests have a made-up `@guest.invalid` address (and `.invalid` can never exist). */
export function isDeliverable(address: string): boolean {
  return ADDRESS.test(address) && !/\.(invalid|test|example|localhost)$/i.test(address) && address.length <= 254;
}

/** A header must be one line. */
export const oneLine = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, " ").trim();

/**
 * `tlsOptions` is a hook for tests (a private CA for a throw-away certificate). Production uses the system's trusted CAs and ALWAYS
 * verifies the server's certificate: there is no setting to turn that off, because that would make "encrypted" mean nothing.
 */
export function createMailer(cfg: MailConfig | null, logger: Logger, tlsOptions?: ConnectionOptions): Mailer {
  if (!cfg) return disabledMailer;
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.tls === "tls",
    requireTLS: cfg.tls === "starttls", // refuse to continue if the server will not upgrade: no silent downgrade to plain text
    ignoreTLS: cfg.tls === "none",
    auth: cfg.user && cfg.pass ? { user: cfg.user, pass: cfg.pass } : undefined,
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true, ...tlsOptions },
    // An unreachable mail server must not hang requests: every phase gets a short limit.
    connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 15_000, dnsTimeout: 5_000,
    disableFileAccess: true, disableUrlAccess: true, // a message can never pull in a local file or URL
  });
  return {
    enabled: true,
    async send(m) {
      if (!isDeliverable(m.to)) throw new Error("recipient is not a deliverable address");
      try {
        await transport.sendMail({ from: cfg.from, to: m.to, subject: oneLine(m.subject).slice(0, 200), text: m.text, html: m.html, headers: { "Auto-Submitted": "auto-generated" } });
      } catch (err) {
        // Say what failed (connection, TLS, login, rejection) but not the recipient, the message or any credential.
        const e = err as { code?: string; responseCode?: number };
        logger.warn({ code: e.code, responseCode: e.responseCode, host: cfg.host }, "email delivery failed");
        throw new Error("email delivery failed");
      }
    },
  };
}
