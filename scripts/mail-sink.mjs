// A tiny SMTP server for the browser journey: accepts every message on 127.0.0.1 and saves it as <dir>/<n>.json
// ({ to, subject, text, html }). It never relays anything anywhere. Usage: node scripts/mail-sink.mjs <port> <dir>
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SMTPServer } from "smtp-server";
import { simpleParser } from "mailparser";

const [port, dir] = [Number(process.argv[2]), process.argv[3]];
if (!port || !dir) { console.error("usage: mail-sink.mjs <port> <dir>"); process.exit(2); }
mkdirSync(dir, { recursive: true });
let n = 0;
new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS", "AUTH"], logger: false,
  onData(stream, session, cb) {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", async () => {
      const mail = await simpleParser(Buffer.concat(chunks));
      writeFileSync(path.join(dir, `${String(++n).padStart(4, "0")}.json`), JSON.stringify({ to: session.envelope.rcptTo.map((r) => r.address), subject: mail.subject, text: mail.text, html: mail.html }));
      cb();
    });
  },
}).listen(port, "127.0.0.1", () => console.log(`mail sink on 127.0.0.1:${port} -> ${dir}`));
