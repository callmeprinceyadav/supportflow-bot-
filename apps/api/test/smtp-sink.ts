import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { SMTPServer } from "smtp-server";
import { simpleParser, type ParsedMail } from "mailparser";

export interface Received { from: string; to: string[]; mail: ParsedMail; raw: string; tls: boolean; user: string | null }

export interface Sink {
  port: number;
  /** PEM of the throw-away CA that signed the sink's certificate (a test passes it to the mailer as its trusted CA). */
  ca: string;
  messages: Received[];
  /** Make the server refuse the next messages (451 = "try later") or stop offering a feature. */
  failWith: number | null;
  close: () => Promise<void>;
}

/** A real SMTP server on 127.0.0.1 that keeps what it receives. Real protocol, real STARTTLS, optional login: nothing is mocked in the mailer. */
export async function startSink(opts: { auth?: { user: string; pass: string }; offerStartTls?: boolean } = {}): Promise<Sink> {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-smtp-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { cwd: dir, stdio: "ignore" });
  const key = readFileSync(path.join(dir, "key.pem")), cert = readFileSync(path.join(dir, "cert.pem"));
  rmSync(dir, { recursive: true, force: true });

  const sink: Sink = { port: 0, ca: cert.toString(), messages: [], failWith: null, close: async () => undefined };
  const server = new SMTPServer({
    key, cert, logger: false, authOptional: !opts.auth, allowInsecureAuth: false,
    disabledCommands: opts.offerStartTls === false ? ["STARTTLS"] : [],
    onAuth(auth, _session, cb) {
      if (opts.auth && auth.username === opts.auth.user && auth.password === opts.auth.pass) cb(null, { user: auth.username });
      else cb(new Error("Invalid login"));
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", async () => {
        if (sink.failWith) { const e = Object.assign(new Error("try again later"), { responseCode: sink.failWith }); return cb(e); }
        const raw = Buffer.concat(chunks);
        sink.messages.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : "", to: session.envelope.rcptTo.map((r) => r.address),
          mail: await simpleParser(raw), raw: raw.toString("utf8"), tls: !!session.secure, user: session.user ? String((session.user as { user?: string }).user ?? session.user) : null,
        });
        cb();
      });
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  sink.port = (server.server.address() as AddressInfo).port;
  sink.close = () => new Promise((r) => server.close(() => r()));
  return sink;
}
