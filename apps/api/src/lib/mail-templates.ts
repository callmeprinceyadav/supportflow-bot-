import { oneLine, type MailMessage } from "./mailer.ts";

/** Everything a person typed (names, subjects, replies) goes through this before it reaches the HTML part of an email. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s: string) => s.replace(/\s+/g, " ").trim();

type Content = Pick<MailMessage, "subject" | "text" | "html">;

function layout(opts: { heading: string; paragraphs: string[]; button?: { label: string; url: string }; footer: string }): { html: string; text: string } {
  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" style="max-width:520px;background:#ffffff;border-radius:12px;padding:28px" cellpadding="0" cellspacing="0"><tr><td>
<h1 style="margin:0 0 16px;font-size:20px">${esc(opts.heading)}</h1>
${opts.paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5">${esc(p)}</p>`).join("\n")}
${opts.button ? `<p style="margin:22px 0"><a href="${esc(opts.button.url)}" style="background:#4338ca;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:8px;font-size:15px;display:inline-block">${esc(opts.button.label)}</a></p>
<p style="margin:0 0 14px;font-size:13px;color:#475569;word-break:break-all">If the button does not work, copy this address into your browser:<br>${esc(opts.button.url)}</p>` : ""}
<p style="margin:22px 0 0;font-size:12px;line-height:1.5;color:#64748b">${esc(opts.footer)}</p>
</td></tr></table></td></tr></table></body></html>`;
  const text = [opts.heading, "", ...opts.paragraphs.flatMap((p) => [p, ""]), ...(opts.button ? [`${opts.button.label}: ${opts.button.url}`, ""] : []), "--", opts.footer].join("\n");
  return { html, text };
}

export function resetEmail(a: { name: string; url: string; minutes: number }): Content {
  const { html, text } = layout({
    heading: "Reset your password",
    paragraphs: [`Hi ${plain(a.name)},`, `Someone asked to reset the password for your SupportFlow account. This link works once and expires in ${a.minutes} minutes.`],
    button: { label: "Choose a new password", url: a.url },
    footer: "If this was not you, ignore this email: your password stays the same. Nobody can use the link without this message.",
  });
  return { subject: "Reset your SupportFlow password", text, html };
}

export function invitationEmail(a: { orgName: string; inviterName: string; role: "ADMIN" | "AGENT"; url: string; days: number }): Content {
  const role = a.role === "ADMIN" ? "an administrator" : "a support agent";
  const { html, text } = layout({
    heading: `Join ${plain(a.orgName)} on SupportFlow`,
    paragraphs: [`${plain(a.inviterName)} invited you to join ${plain(a.orgName)} as ${role}.`, `The invitation works once and expires in ${a.days} days.`],
    button: { label: "Accept the invitation", url: a.url },
    footer: "If you were not expecting this, you can ignore the email: nothing happens unless you open the link.",
  });
  return { subject: `You are invited to ${oneLine(clip(plain(a.orgName), 80))} on SupportFlow`, text, html };
}

export function replyEmail(a: { name: string; orgName: string; ref: string; subject: string; reply: string; url: string; settingsUrl: string }): Content {
  const { html, text } = layout({
    heading: `${plain(a.orgName)} replied to your request`,
    paragraphs: [`Hi ${plain(a.name)},`, `${a.ref} “${clip(plain(a.subject), 100)}”`, clip(plain(a.reply), 600)],
    button: { label: "Open the conversation", url: a.url },
    footer: `You get this email because you have a support request open with ${plain(a.orgName)}. To stop these emails, turn them off at ${a.settingsUrl}. Replying to this email does not reach anyone: please use the button.`,
  });
  return { subject: `${a.ref}: new reply from ${oneLine(clip(plain(a.orgName), 60))}`, text, html };
}
