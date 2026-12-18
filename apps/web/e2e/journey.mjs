import { chromium } from "playwright-core";
import fs from "node:fs";
import { strToU8, zipSync } from "fflate";
import { makeBlankPdf, makePdf } from "@supportflow/integrations/testing";

const BASE = "http://127.0.0.1:3100";
const base = process.env.HOME + "/.cache/ms-playwright";
const exe = fs.readdirSync(base).filter(d => d.startsWith("chromium_headless_shell-")).sort().reverse()
  .flatMap(d => fs.readdirSync(`${base}/${d}`).map(s => `${base}/${d}/${s}/chrome-headless-shell`)).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath: exe });

const results = [], problems = [];
const run = Date.now().toString(36);
async function step(name, fn) {
  try { await fn(); results.push(["PASS", name]); console.log("PASS", name); }
  catch (e) { results.push(["FAIL", name]); console.log("FAIL", name, "->", String(e.message).split("\n").slice(0, 4).join(" | ")); }
}
async function newUser(label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  // "Failed to load resource" console lines just echo HTTP 4xx; those are judged below by URL.
  page.on("console", m => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(`[${label}] console: ${m.text()}`); });
  page.on("pageerror", e => problems.push(`[${label}] pageerror: ${e.message}`));
  page.on("response", r => {
    const path = new URL(r.url()).pathname, s = r.status();
    if (s >= 500) problems.push(`[${label}] ${s} ${path}`);
    // 4xx are only acceptable where a step provokes them on purpose:
    const expected = [[401, /^\/api\/auth\/login$/], [403, /^\/api\/(org\/members|dashboard\/admin|knowledge\/documents|analytics\/overview|analytics\/gaps)$/], [404, /^\/api\/tickets\/[0-9a-f-]{36}$/], [415, /^\/api\/knowledge\/documents$/], [409, /^\/api\/knowledge\/documents$/], [400, /^\/api\/knowledge\/web$/]];
    if (s >= 400 && !expected.some(([c, re]) => c === s && re.test(path))) problems.push(`[${label}] unexpected ${s} ${path}`);
  });
  return { ctx, page };
}
// Ports of the two stand-in "customer websites" (other projects on this machine may use 3200): E2E_SITE_PORT and E2E_SITE_PORT + 1.
const SITE_A = Number(process.env.E2E_SITE_PORT ?? 3200), SITE_B = SITE_A + 1;
const SHOTS = process.env.E2E_SHOTS ?? "e2e/shots"; fs.mkdirSync(SHOTS, { recursive: true });
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

const admin = await newUser("admin"), cust = await newUser("customer"), agent = await newUser("agent");
let portalUrl, inviteUrl, ticketUrl;
const PW = "correct-horse-battery";

// Email: the stack sends through a local SMTP sink that saves each message as a file (scripts/mail-sink.mjs). The stack runs WITHOUT
// EXPOSE_DEV_TOKENS, so every link below can only come from an email, exactly like a real server.
const MAILDIR = process.env.E2E_MAIL_DIR ?? "/tmp/supportflow-e2e/mail";
const mails = () => (fs.existsSync(MAILDIR) ? fs.readdirSync(MAILDIR).sort().map(f => JSON.parse(fs.readFileSync(`${MAILDIR}/${f}`, "utf8"))) : []);
async function mailTo(address, subject, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = mails().filter(x => x.to.includes(address) && subject.test(x.subject)).pop();
    if (m) return m;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`no email to ${address} matching ${subject}`);
}
const linkIn = (m, path) => { const r = new RegExp(`http://127\\.0\\.0\\.1:3100${path}\\?token=[A-Za-z0-9_-]+`).exec(m.text); if (!r) throw new Error(`no ${path} link in the email`); return r[0]; };

await step("admin registers a company and lands on the dashboard", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/register`);
  await p.getByLabel("Company name").fill(`Acme ${run}`);
  await p.getByLabel("Your name").fill("Alice Admin");
  await p.getByLabel("Work email").fill(`alice-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create workspace" }).click();
  await p.waitForURL(`${BASE}/app`);
  await p.getByRole("heading", { name: "Overview" }).waitFor();
  await shot(p, "01-admin-empty-dashboard");
});

await step("settings shows the customer portal link", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/settings`);
  portalUrl = await p.getByLabel("Customer portal link").inputValue();
  if (!portalUrl.includes("/portal/acme-")) throw new Error("bad portal link " + portalUrl);
});

await step("admin invites an agent: the page says it was emailed (no link shown), and the invitation arrives by email", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/team`);
  await p.getByLabel("Email").fill(`agent-${run}@example.com`);
  await p.getByRole("button", { name: "Create invitation" }).click();
  await p.getByText(`Invitation emailed to agent-${run}@example.com`).waitFor();
  if (await p.getByLabel("Invitation link").count()) throw new Error("the page handed the admin a link although the email was sent");
  const m = await mailTo(`agent-${run}@example.com`, /invited to Acme/);
  inviteUrl = linkIn(m, "/accept-invitation");
  if (!/Acme/.test(m.text) || !/Alice Admin/.test(m.text)) throw new Error("email lacks the company or inviter name");
  await p.getByText("Pending invitations").waitFor();
  await shot(p, "02-admin-team");
});

await step("agent accepts the invitation and sees the agent dashboard", async () => {
  const p = agent.page;
  await p.goto(inviteUrl.replace("http://127.0.0.1:3100", BASE));
  await p.getByLabel("Your name").fill("Bob Agent");
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Accept invitation" }).click();
  await p.waitForURL(`${BASE}/app`);
  await p.getByRole("heading", { name: "Your dashboard" }).waitFor();
});

await step("customer signs up through the portal, lands on the assistant, and sees an empty 'My requests'", async () => {
  const p = cust.page;
  await p.goto(portalUrl);
  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Your name").fill("Carol Customer");
  await p.getByLabel("Email").fill(`carol-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await p.getByRole("heading", { name: "Ask a question" }).waitFor();
  await shot(p, "03-customer-assistant-empty");
  await p.getByRole("link", { name: "My requests" }).click();
  await p.waitForURL(`${BASE}/app/tickets`);
  await p.getByText("You have no requests yet").waitFor();
});

await step("customer opens a request", async () => {
  const p = cust.page;
  await p.getByRole("link", { name: "New request" }).first().click();
  await p.getByLabel("Subject").fill("I was charged twice for my plan");
  await p.getByLabel(/Category/).fill("Billing");
  await p.getByLabel("Details").fill("My card shows two charges of $20 on the 1st. Please refund one.");
  await p.getByRole("button", { name: "Send request" }).click();
  await p.waitForURL(/\/app\/tickets\/[0-9a-f-]{36}$/);
  ticketUrl = p.url();
  await p.getByRole("heading", { name: "I was charged twice for my plan" }).waitFor();
  await p.getByText("Waiting for an agent").waitFor();
  await shot(p, "04-customer-ticket");
});

await step("agent sees it on the dashboard as unassigned and claims it", async () => {
  const p = agent.page;
  await p.goto(`${BASE}/app`);
  await p.getByText("I was charged twice for my plan").waitFor();
  await shot(p, "05-agent-dashboard");
  await p.goto(ticketUrl);
  await p.getByRole("button", { name: "Assign to me" }).click();
  await p.getByText(/Status Open → In progress/).waitFor();
});

await step("agent leaves an internal note and a public reply, then waits on the customer", async () => {
  const p = agent.page;
  await p.getByLabel("Reply").fill("Customer has a history of duplicate charges - check Stripe.");
  await p.getByLabel(/Internal note \(hidden/).check();
  await p.getByRole("button", { name: "Add note" }).click();
  await p.getByText("Internal note · customers can’t see this").waitFor();
  await p.getByLabel("Reply").fill("Sorry about that, Carol. Can you tell me the last 4 digits of the card?");
  await p.getByRole("button", { name: "Send reply" }).click();
  await p.getByText("Sorry about that, Carol").waitFor();
  await p.getByRole("button", { name: "Waiting for customer" }).click();
  await p.getByText(/In progress → Waiting for customer/).waitFor();
  await shot(p, "06-agent-ticket");
});

await step("EMAIL: the customer is emailed the public reply (link to the ticket, opt-out address), and the internal note is in no email", async () => {
  const m = await mailTo(`carol-${run}@example.com`, /new reply from Acme/);
  if (!m.text.includes("last 4 digits of the card")) throw new Error("reply text missing from the email");
  if (!m.text.includes("http://127.0.0.1:3100/app/tickets/")) throw new Error("no ticket link");
  if (!m.text.includes("http://127.0.0.1:3100/app/notifications")) throw new Error("no way to turn emails off");
  if (mails().some(x => /duplicate charges|Stripe/.test(`${x.text}${x.html}`))) throw new Error("INTERNAL NOTE leaked into an email");
  if (mails().filter(x => x.to.includes(`agent-${run}@example.com`) && /new reply/.test(x.subject)).length) throw new Error("staff were emailed about a ticket");
});

await step("customer sees the public reply but NOT the internal note, and is told we're waiting on them", async () => {
  const p = cust.page;
  await p.reload();
  await p.getByText("Sorry about that, Carol").waitFor();
  await p.getByText("We’re waiting for your reply.").waitFor();
  const text = await p.locator("body").innerText();
  if (/Stripe|history of duplicate/.test(text)) throw new Error("INTERNAL NOTE LEAKED TO CUSTOMER");
  await shot(p, "07-customer-sees-reply");
});

await step("customer replies and the ticket goes back to the agent (In progress)", async () => {
  const p = cust.page;
  await p.getByLabel("Reply").fill("It ends in 4242.");
  await p.getByRole("button", { name: "Send reply" }).click();
  await p.getByText("It ends in 4242.").waitFor();
  await agent.page.reload();
  await agent.page.getByText("It ends in 4242.").waitFor();
  await agent.page.getByText("In progress", { exact: true }).first().waitFor();
});

await step("agent resolves the ticket", async () => {
  const p = agent.page;
  await p.getByRole("button", { name: "Resolved" }).click();
  await p.getByText(/→ Resolved/).waitFor();
});

await step("list filters + search work and are reflected in the URL", async () => {
  const p = agent.page;
  await p.goto(`${BASE}/app/tickets`);
  await p.getByLabel("Status").selectOption("RESOLVED");
  await p.waitForURL(/status=RESOLVED/);
  await p.getByText("I was charged twice").waitFor();
  await p.getByLabel("Status").selectOption("OPEN");
  await p.getByText("No tickets match these filters").waitFor();
  await p.getByRole("button", { name: "Clear filters" }).click();
  await p.getByLabel("Search tickets").fill("charged");
  await p.waitForURL(/q=charged/);
  await p.getByText("I was charged twice").waitFor();
  await shot(p, "08-ticket-list");
});

await step("admin dashboard shows the real numbers", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app`);
  await p.getByRole("heading", { name: "Overview" }).waitFor();
  await p.getByText("Total tickets").waitFor();
  const total = await p.locator("p", { hasText: /^Total tickets$/ }).locator("xpath=following-sibling::p[1]").innerText();
  const resolved = await p.locator("p", { hasText: /^Resolved$/ }).locator("xpath=following-sibling::p[1]").innerText();
  if (total.trim() !== "1" || resolved.trim() !== "1") throw new Error(`expected 1/1, got ${total}/${resolved}`);
  await p.getByRole("img", { name: /Tickets by priority/ }).waitFor();
  await p.waitForTimeout(800);
  await shot(p, "09-admin-dashboard");
});


// ---------------- Knowledge base (Phase 4) ----------------
admin.page.on("dialog", (d) => d.accept()); // confirm() prompts (delete)
const pdfFile = async (name, pages) => ({ name, mimeType: "application/pdf", buffer: await makePdf(pages) });
// pdf-lib stamps a creation time, so two builds of the same text differ byte-for-byte: build once, reuse.
const refundPdf = await pdfFile("refund-policy.pdf", ["REFUND POLICY\nCustomers may request a full refund within thirty days of purchase.", "SHIPPING\nOrders are dispatched by courier within two business days."]);
const rowOf = (p, title) => p.getByRole("listitem").filter({ has: p.getByRole("heading", { name: title }) });

await step("admin uploads a PDF and watches it go from queued/processing to Ready by itself", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/knowledge`);
  await p.getByRole("heading", { name: "Knowledge base", exact: true }).waitFor();
  await p.getByLabel(/^File\b/).setInputFiles(refundPdf); // the SAME bytes are re-used below to test duplicate detection
  await p.getByLabel(/^Title/).fill("Refund Policy");
  await p.getByLabel(/^Category/).fill("Billing");
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  await p.getByText("Uploaded “Refund Policy”").waitFor();
  const row = rowOf(p, "Refund Policy");
  await row.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 }); // no reload: the page polls
  await row.getByText("2 searchable sections").waitFor();
  await row.getByText("2 pages").waitFor();
  await shot(p, "11-knowledge-ready");
});

await step("search finds text INSIDE a document, and says so when nothing matches", async () => {
  const p = admin.page;
  await p.getByLabel("Search documents").fill("courier");
  await rowOf(p, "Refund Policy").waitFor();
  await p.getByLabel("Search documents").fill("zzzznomatch");
  await p.getByText("No documents match these filters").waitFor();
  await p.getByLabel("Search documents").fill("");
  await rowOf(p, "Refund Policy").waitFor();
});

await step("a text file pretending to be a PDF is rejected with a clear message", async () => {
  const p = admin.page;
  await p.getByLabel(/^File\b/).setInputFiles({ name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("just some text, definitely not a PDF") });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  await p.getByRole("alert").filter({ hasText: "does not look like a PDF" }).waitFor();
});

await step("an unsupported extension is stopped in the browser before uploading", async () => {
  const p = admin.page;
  await p.getByLabel(/^File\b/).setInputFiles({ name: "notes.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("hi") });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  await p.getByRole("alert").filter({ hasText: "Supported files are PDF, Word" }).waitFor();
});

await step("uploading the exact same file again is refused as a duplicate", async () => {
  const p = admin.page;
  await p.getByLabel(/^File\b/).setInputFiles({ ...refundPdf, name: "copy-with-another-name.pdf" }); // same bytes, different filename
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  await p.getByRole("alert").filter({ hasText: "already in your knowledge base" }).waitFor();
});

await step("a scanned (no-text) PDF ends Failed with an explanation and a Retry button", async () => {
  const p = admin.page;
  await p.getByLabel(/^File\b/).setInputFiles({ name: "scanned.pdf", mimeType: "application/pdf", buffer: await makeBlankPdf(2) });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  const row = rowOf(p, "scanned");
  await row.getByText("Failed", { exact: true }).waitFor({ timeout: 30000 });
  await row.getByText(/scanned or image-only PDF/).waitFor();
  await row.getByRole("button", { name: "Retry processing" }).waitFor();
  await shot(p, "12-knowledge-failed");
});

await step("replacing a file creates version 2 and it is processed again", async () => {
  const p = admin.page;
  const row = rowOf(p, "Refund Policy");
  await row.locator('input[type="file"]').setInputFiles(await pdfFile("refund-policy-v2.pdf", ["WARRANTY\nAll hardware carries a two year limited warranty covering defects."]));
  await row.getByText(/version 2/).waitFor();
  await row.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
  await row.getByText("1 searchable section").waitFor();
  await p.getByLabel("Search documents").fill("warranty");
  await rowOf(p, "Refund Policy").waitFor(); // new text is searchable...
  await p.getByLabel("Search documents").fill("courier");
  await p.getByText("No documents match these filters").waitFor(); // ...and the old text is gone
  await p.getByLabel("Search documents").fill("");
});


// ---------------- More knowledge sources (Phase 15): Word, FAQ, web pages ----------------
const wordFile = (name, paragraphs) => ({ name, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: Buffer.from(zipSync({
  "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
  "word/document.xml": strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(([text, style]) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`),
})) });

await step("admin uploads a Word file: it is read, shows as Word with no page count, and a text file works too", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/knowledge`);
  await p.getByLabel(/^File\b/).setInputFiles(wordFile("loyalty.docx", [["Loyalty programme", "Heading1"], ["Members earn three points for every euro spent. Five hundred points can be exchanged for a ten euro voucher at checkout."]]));
  await p.getByLabel(/^Title/).fill("Loyalty Programme");
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  const row = rowOf(p, "Loyalty Programme");
  await row.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
  await row.getByText(/^Word · loyalty\.docx/).waitFor();
  await row.getByText("1 searchable section").waitFor();
  if (await row.getByText(/\d+ pages?\b/).count()) throw new Error("a Word file must not show a page count");
  await p.getByLabel(/^File\b/).setInputFiles({ name: "hours.md", mimeType: "text/markdown", buffer: Buffer.from("# Opening hours\n\nThe service desk is open from nine to five on weekdays and closed on public holidays.") });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  const txt = rowOf(p, "hours");
  await txt.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
  await txt.getByText(/^Text · hours\.md/).waitFor();
  await shot(p, "11b-knowledge-word");
});

await step("a damaged Word file ends Failed with an explanation; the old .doc format is stopped in the browser", async () => {
  const p = admin.page;
  await p.getByLabel(/^File\b/).setInputFiles({ name: "broken.docx", mimeType: "application/octet-stream", buffer: Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.from("this is not really a word document at all")]) });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  const row = rowOf(p, "broken");
  await row.getByText("Failed", { exact: true }).waitFor({ timeout: 30000 });
  await row.getByText(/could not be read as a Word/).waitFor();
  await p.getByLabel(/^File\b/).setInputFiles({ name: "old.doc", mimeType: "application/msword", buffer: Buffer.from("x") });
  await p.getByRole("button", { name: "Upload", exact: true }).click();
  await p.getByRole("alert").filter({ hasText: "Save the file as .docx" }).waitFor();
});

await step("admin writes a FAQ (typed, then pasted), saves it, edits it, and the questions come back", async () => {
  const p = admin.page;
  await p.getByRole("button", { name: "Write a FAQ" }).click();
  await p.getByLabel("Title", { exact: true }).fill("Hotline FAQ");
  await p.getByLabel("Question 1", { exact: true }).fill("What does error code HX-3302 mean?");
  await p.getByLabel("Answer 1", { exact: true }).fill("HX-3302 means the water pump needs descaling. Run the descale cycle and restart the machine.");
  await p.getByRole("button", { name: "Paste several at once" }).click();
  await p.getByLabel("Paste questions and answers").fill("Q: How long is the machine warranty on parts?\nA: Replacement parts are covered for ninety days.\n\nthis line is not a valid entry");
  await p.getByRole("button", { name: "Add these" }).click();
  await p.getByRole("alert").filter({ hasText: /Entry 2/ }).waitFor(); // a bad entry is reported, never dropped silently
  await p.getByLabel("Paste questions and answers").fill("Q: How long is the machine warranty on parts?\nA: Replacement parts are covered for ninety days.");
  await p.getByRole("button", { name: "Add these" }).click();
  await p.getByLabel("Question 2", { exact: true }).waitFor();
  await p.getByRole("button", { name: "Save FAQ" }).click();
  await p.getByText(/Saved “Hotline FAQ” with 2 questions/).waitFor();
  const row = rowOf(p, "Hotline FAQ");
  await row.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
  await row.getByText(/^FAQ · /).waitFor();
  await row.getByText("2 questions").waitFor();
  await row.getByRole("button", { name: "Edit questions" }).click();
  await row.getByLabel("Question 1", { exact: true }).waitFor();
  if ((await row.getByLabel("Question 1", { exact: true }).inputValue()) !== "What does error code HX-3302 mean?") throw new Error("the saved question did not load");
  await row.getByLabel("Answer 2", { exact: true }).fill("Replacement parts are covered for ninety days, and the machine itself for two years.");
  await row.getByRole("button", { name: "Save questions" }).click();
  await row.getByText(/version 2/).waitFor();
  await row.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
  await shot(p, "11c-knowledge-faq");
});

await step("a web page address that points inside the server's own network is refused with an explanation, and nothing is added", async () => {
  const p = admin.page;
  const before = await p.evaluate(async () => (await (await fetch("/api/knowledge/documents")).json()).total);
  await p.getByRole("button", { name: "Add a web page" }).click();
  for (const url of ["http://127.0.0.1/api/health", "http://169.254.169.254/latest/meta-data/", "http://localhost/"]) {
    await p.getByLabel("Page address").fill(url);
    await p.getByRole("button", { name: "Add page" }).click();
    await p.getByRole("alert").filter({ hasText: "private or internal network" }).waitFor();
  }
  const after = await p.evaluate(async () => (await (await fetch("/api/knowledge/documents")).json()).total);
  if (after !== before) throw new Error("a refused address was added anyway");
  await p.getByRole("button", { name: "Upload a file" }).click();
});

// ---------------- AI assistant (Phase 5) ----------------
// NOTE: written against REAL Gemini on a disposable stack (docs/deployment.md). With the offline stand-ins the keyword tool rules
// propose a ticket after every miss, so the honest-refusal steps below cannot pass offline.
const ask = async (p, text) => { await p.getByLabel("Your question").fill(text); await p.getByRole("button", { name: "Ask", exact: true }).click(); };

await step("customer asks a question the knowledge base covers: gets an answer with a numbered, expandable source", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/assistant`);
  await p.getByText("How can I help?").waitFor();
  await ask(p, "What warranty covers hardware defects?");
  await p.getByText("Sources", { exact: true }).waitFor({ timeout: 20000 });
  await p.getByRole("log").getByLabel("source 1").first().waitFor();
  const summary = p.getByText(/Refund Policy · page 1/);
  await summary.waitFor();
  await summary.click();
  await p.getByText(/two year limited warranty/).last().waitFor(); // the quoted passage that supports the answer
  await shot(p, "13-assistant-answer");
});

await step("UX: admin sets suggested questions; the customer's 'hi' gets a friendly reply with them; a click asks it; answers can be rated and their sources opened", async () => {
  const a = admin.page;
  await a.goto(`${BASE}/app/settings`);
  await a.getByLabel("Suggested questions").fill("What warranty covers hardware defects?\nHow do refunds work?");
  await a.getByRole("button", { name: "Save questions" }).click();
  await a.getByText("Saved. Customers will see these in the assistant.").waitFor();

  const p = cust.page;
  const helpfulBefore = await p.getByRole("button", { name: "Helpful", exact: true }).count();
  await ask(p, "hi");
  await p.getByRole("log").getByText(/Ask me anything covered by our documentation/).last().waitFor({ timeout: 20000 });
  const chips = p.getByRole("group", { name: "Suggested questions" });
  await chips.getByRole("button", { name: "What warranty covers hardware defects?" }).click();
  await p.waitForFunction((n) => document.querySelectorAll('button[aria-label="Helpful"]').length > n, helpfulBefore, { timeout: 30000 });
  // clicking a numbered marker in the answer opens that source
  await p.getByRole("log").getByLabel("source 1").last().click();
  await p.getByText(/two year limited warranty/).last().waitFor();
  const helpful = p.getByRole("button", { name: "Helpful", exact: true }).last();
  await helpful.click();
  await p.getByText("Thanks for the feedback.").last().waitFor();
  if ((await helpful.getAttribute("aria-pressed")) !== "true") throw new Error("vote not shown as pressed");
  await shot(p, "13b-assistant-greeting-and-feedback");
});

await step("an unanswerable question gets the honest refusal and a prefilled request to a human", async () => {
  const p = cust.page;
  await ask(p, "What is the capital of France?");
  await p.getByText(/couldn.t find a reliable answer/).waitFor({ timeout: 20000 });
  await shot(p, "14-assistant-abstain");
  await p.getByRole("link", { name: "Send this to our support team" }).click();
  await p.waitForURL(/\/app\/tickets\/new\?/);
  const subject = await p.getByLabel("Subject").inputValue();
  if (!subject.includes("capital of France")) throw new Error(`subject not prefilled: ${subject}`);
  if (!(await p.getByLabel("Details").inputValue()).includes("could not find an answer")) throw new Error("details not prefilled");
});

await step("the conversation is still there after a reload, and the chat fits a 375px phone", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/assistant`);
  const log = p.getByRole("log"); // (the same question text also appears in the conversation dropdown)
  await log.getByText("What warranty covers hardware defects?").first().waitFor(); // asked twice: typed, then via a suggestion
  await log.getByText("What is the capital of France?").waitFor();
  await p.setViewportSize({ width: 375, height: 800 });
  await p.waitForTimeout(400);
  const [sw, cw] = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  if (sw > cw + 1) throw new Error(`scrollWidth ${sw} > ${cw}`);
  await shot(p, "m-assistant");
  await p.setViewportSize({ width: 1280, height: 800 });
});


// ---------------- AI tool calling (Phase 6) ----------------
// These steps depend on the model choosing the right tool. With the real Gemini the choice has been stable in the eval, but a failure
// here can also mean the model's behaviour changed: check docs/ai-architecture.md and re-run `npm run eval`.
let assistantRef, assistantTicketUrl;
const ticketCount = (p) => p.evaluate(async () => (await (await fetch("/api/tickets?pageSize=50")).json()).total);

await step("a problem the documents can't solve becomes a PROPOSAL; nothing is created until the customer confirms (and edits the draft)", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/assistant`);
  await p.getByRole("log").waitFor();
  const before = await ticketCount(p);
  await ask(p, "I paid for the Pro plan yesterday but my account still shows the Free plan.");
  const card = p.getByRole("group", { name: "Confirm support request" });
  await card.waitFor({ timeout: 40000 });
  if ((await ticketCount(p)) !== before) throw new Error("a ticket exists BEFORE confirmation");
  await shot(p, "15-assistant-proposal");
  await card.getByLabel("Subject").fill("Pro plan not showing after payment");
  await card.getByRole("button", { name: "Create request" }).click();
  const done = p.getByText(/I've created request SF-[0-9A-F]{8}/);
  await done.waitFor({ timeout: 30000 });
  assistantRef = /SF-[0-9A-F]{8}/.exec(await done.innerText())[0];
  if ((await ticketCount(p)) !== before + 1) throw new Error("expected exactly one new ticket");
  await p.getByText(`Sent to our team as ${assistantRef}.`).waitFor();
  await shot(p, "16-assistant-confirmed");
  await p.getByRole("link", { name: new RegExp(`View ${assistantRef}`) }).click();
  await p.waitForURL(/\/app\/tickets\/[0-9a-f-]{36}$/);
  assistantTicketUrl = p.url();
  await p.getByRole("heading", { name: "Pro plan not showing after payment" }).waitFor();
  await p.getByText(assistantRef).first().waitFor();
});

await step("the agent sees the assistant conversation that led to the ticket; the customer's own view doesn't include it", async () => {
  const p = agent.page;
  await p.goto(assistantTicketUrl);
  await p.getByText("Assistant conversation").waitFor();
  await p.getByText(/What the customer asked the assistant/).click();
  await p.getByText(/Pro plan yesterday/).first().waitFor();
  if (await cust.page.getByText("Assistant conversation").count()) throw new Error("customer can see the staff-only conversation card");
});

await step("asking about a ticket's status answers from the database, with a link", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/assistant`);
  await ask(p, "What is the status of my ticket?");
  await p.getByRole("log").getByText(new RegExp(`${assistantRef}.*is open`)).last().waitFor({ timeout: 40000 });
});

await step("a proposal can be declined: nothing is created and the card cannot be used again", async () => {
  const p = cust.page;
  const before = await ticketCount(p);
  await ask(p, "I want to talk to a real person please");
  const card = p.getByRole("group", { name: "Confirm talking to a person" });
  await card.waitFor({ timeout: 40000 });
  await card.getByRole("button", { name: "Not now" }).click();
  await p.getByText(/No problem\. I haven't sent anything/).waitFor();
  await p.getByText("You chose not to send this.").waitFor();
  if ((await ticketCount(p)) !== before) throw new Error("a ticket was created although the customer declined");
});

await step("confirming a handoff attaches to the customer's open ticket instead of opening a duplicate", async () => {
  const p = cust.page;
  const before = await ticketCount(p);
  await ask(p, "Please connect me with a human agent");
  const card = p.getByRole("group", { name: "Confirm talking to a person" }).last();
  await card.getByRole("button", { name: "Yes, connect me with a person" }).click({ timeout: 40000 });
  await p.getByText(/(asked|told) our team/).last().waitFor({ timeout: 30000 });
  if ((await ticketCount(p)) !== before) throw new Error("handoff opened a duplicate ticket");
});

await step("a different customer starts with a clean slate (no access to the first customer's conversation)", async () => {
  const other = await newUser("customer3");
  const p = other.page;
  await p.goto(portalUrl);
  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Your name").fill("Dave");
  await p.getByLabel("Email").fill(`dave-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await p.getByText("How can I help?").waitFor();
  // The organisation's suggested-question buttons are shared by design (they may mention "warranty"), so they are excluded;
  // everything else in the chat, and the API's own list, must be empty for a brand-new customer.
  const convs = await p.evaluate(async () => (await (await fetch("/api/assistant/conversations")).json()).conversations.length);
  if (convs !== 0) throw new Error(`a new customer sees ${convs} conversation(s)`);
  const text = await p.getByRole("log").evaluate((el) => { const c = el.cloneNode(true); c.querySelectorAll('[role="group"]').forEach((g) => g.remove()); return c.innerText; });
  if (text.includes("warranty") || text.includes("capital of France")) throw new Error("another customer's conversation is visible");
  await other.ctx.close();
});

await step("a customer asks about the Word file and the FAQ: answers are sourced from them, with no made-up page number", async () => {
  const other = await newUser("customer-p15");
  const p = other.page;
  await p.goto(portalUrl);
  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Your name").fill("Piper");
  await p.getByLabel("Email").fill(`piper-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await p.getByText("How can I help?").waitFor();
  await ask(p, "How many points do I earn per euro in the loyalty programme?");
  await p.getByText("Sources", { exact: true }).waitFor({ timeout: 30000 });
  const word = p.getByText(/Loyalty Programme/);
  await word.first().waitFor();
  if (await p.getByText(/Loyalty Programme · page/).count()) throw new Error("a Word source must not claim a page number");
  await ask(p, "What does error code HX-3302 mean?");
  await p.getByText(/Hotline FAQ/).first().waitFor({ timeout: 30000 });
  await p.getByText(/descal/i).first().waitFor();
  await shot(p, "13b-assistant-new-sources");
  await other.ctx.close();
});

await step("SECURITY: an agent cannot open the Knowledge page, and the API refuses them too", async () => {
  const p = agent.page;
  await p.goto(`${BASE}/app/knowledge`);
  await p.waitForURL(`${BASE}/app`);
  const status = await p.evaluate(async () => (await fetch("/api/knowledge/documents")).status);
  if (status !== 403) throw new Error(`api status ${status}`);
});

await step("deleting a document removes it from the list", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/knowledge`);
  await rowOf(p, "Refund Policy").getByRole("button", { name: "Delete" }).click();
  await p.getByText("Deleted “Refund Policy”").waitFor();
  await p.getByRole("heading", { name: "Refund Policy" }).waitFor({ state: "detached" });
});

await step("SECURITY: customer is kept out of staff pages, and the API refuses them too", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/team`);
  await p.waitForURL(`${BASE}/app/assistant`); // /app/team -> /app -> customers' home
  const status = await p.evaluate(async () => (await fetch("/api/org/members")).status);
  const dash = await p.evaluate(async () => (await fetch("/api/dashboard/admin")).status);
  if (status !== 403 || dash !== 403) throw new Error(`api statuses ${status}/${dash}`);
});

await step("SECURITY: a second customer cannot open the first customer's ticket", async () => {
  const other = await newUser("customer2");
  const p = other.page;
  await p.goto(portalUrl);
  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Your name").fill("Mallory");
  await p.getByLabel("Email").fill(`mallory-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await p.goto(ticketUrl);
  await p.getByText("Ticket not found").waitFor();
  const leaked = await p.locator("body").innerText();
  if (leaked.includes("charged twice")) throw new Error("TICKET LEAKED");
  await other.ctx.close();
});


// ---------------- Notifications and analytics (Phase 7) ----------------
const bell = (p) => p.getByRole("button", { name: /^Notifications/ });

await step("the customer's bell shows an unread count; opening it lists what happened; clicking one opens the ticket and reads it", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/tickets`);
  await p.getByRole("button", { name: /Notifications, \d+ unread/ }).waitFor({ timeout: 25000 });
  const label = await bell(p).getAttribute("aria-label");
  const before = Number(/(\d+) unread/.exec(label)[1]);
  await bell(p).click();
  const panel = p.getByRole("region", { name: "Notifications" });
  await panel.getByText(/New reply on your request|Your request is now|picked up your request/).first().waitFor();
  await shot(p, "17-notification-bell");
  await panel.getByRole("button", { name: /unread/ }).first().click();
  await p.waitForURL(/\/app\/tickets\/[0-9a-f-]{36}$/);
  const after = await bell(p).getAttribute("aria-label");
  const left = /(\d+) unread/.exec(after);
  if (left && Number(left[1]) >= before) throw new Error(`unread count did not drop: ${before} -> ${after}`);
});

await step("'Mark all read' clears the badge, and the notifications page lists everything with its ticket reference", async () => {
  const p = cust.page;
  await bell(p).click();
  await p.getByRole("region", { name: "Notifications" }).getByRole("button", { name: "Mark all read" }).click();
  await p.getByRole("button", { name: "Notifications", exact: true }).waitFor();
  await p.goto(`${BASE}/app/notifications`);
  await p.getByRole("heading", { name: "Notifications" }).waitFor();
  await p.getByRole("list", { name: "Notifications" }).getByText(/SF-[0-9A-F]{8}/).first().waitFor(); // each item names its ticket reference
});

await step("staff are notified when a customer asks for a person", async () => {
  const p = agent.page;
  await p.goto(`${BASE}/app/tickets`);
  await p.getByRole("button", { name: /Notifications, \d+ unread/ }).waitFor({ timeout: 25000 });
  await bell(p).click();
  await p.getByRole("region", { name: "Notifications" }).getByText("A customer asked for a person").first().waitFor();
});

await step("the admin's analytics page shows real figures, a date range filter, and no cost until prices are configured", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/analytics`);
  await p.getByRole("heading", { name: "Analytics" }).waitFor();
  for (const h of ["Tickets", "Assistant", "AI usage"]) await p.getByRole("heading", { name: h, exact: true }).waitFor();
  await p.getByText("Questions asked").waitFor();
  const created = await p.locator("p", { hasText: /^Created$/ }).locator("xpath=following-sibling::p[1]").innerText();
  if (Number(created.replace(/,/g, "")) < 1) throw new Error(`expected at least 1 ticket created, saw ${created}`);
  await p.getByRole("table", { name: "AI usage by model" }).waitFor();
  await p.getByText("set AI_PRICING to enable").waitFor(); // no invented cost
  await p.getByLabel("Date range").selectOption("7");
  await p.getByText("Questions asked").waitFor();
  const [sw, cw] = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  if (sw > cw + 1) throw new Error(`horizontal scroll ${sw} > ${cw}`);
  await shot(p, "18-analytics");
});

await step("SECURITY: analytics are administrator-only (customers and agents are kept out; the API refuses them)", async () => {
  for (const who of [cust, agent]) {
    const p = who.page;
    await p.goto(`${BASE}/app/analytics`);
    await p.waitForURL(/\/app(\/assistant)?$/);
    for (const url of ["/api/analytics/overview", "/api/analytics/gaps"]) if ((await p.evaluate(async (u) => (await fetch(u)).status, url)) !== 403) throw new Error(`API did not refuse ${url}`);
  }
});

await step("a brand-new customer's bell is empty: nobody else's notifications leak", async () => {
  const other = await newUser("customer4");
  const p = other.page;
  await p.goto(portalUrl);
  await p.getByRole("tab", { name: "Create account" }).click();
  await p.getByLabel("Your name").fill("Erin");
  await p.getByLabel("Email").fill(`erin-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Create account" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await bell(p).click();
  await p.getByRole("region", { name: "Notifications" }).getByText(/Nothing yet/).waitFor();
  if ((await bell(p).getAttribute("aria-label")) !== "Notifications") throw new Error("a new customer has unread notifications");
  await other.ctx.close();
});


// ---------------- XSS (Phase 8): hostile HTML must stay inert text everywhere it is displayed ----------------
await step("XSS: HTML/script in a ticket subject, description, reply and chat question is shown as plain text and never executes", async () => {
  const XSS_SUBJECT = `<img src=x onerror="window.__xss=1"> <b>bold?</b>`;
  const XSS_DESC = `<script>window.__xss=2</script><svg onload="window.__xss=3"></svg> plain words`;
  const XSS_REPLY = `<a href="javascript:window.__xss=4">click me</a> <iframe srcdoc="<script>parent.__xss=5</script>"></iframe>`;
  let dialogs = 0;
  for (const who of [cust, agent]) who.page.on("dialog", async (d) => { dialogs++; await d.dismiss(); });

  const created = await cust.page.evaluate(async ([subject, description]) => {
    const r = await fetch("/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subject, description }) });
    return r.json();
  }, [XSS_SUBJECT, XSS_DESC]);
  if (!created.id) throw new Error("could not create the XSS ticket: " + JSON.stringify(created));

  const inert = async (p, label) => {
    const hostile = await p.evaluate(() => ({
      img: document.querySelectorAll("main img[src='x']").length,
      svg: document.querySelectorAll("main svg[onload]").length,
      scripts: document.querySelectorAll("main script").length,
      iframes: document.querySelectorAll("main iframe").length,
      jsLinks: [...document.querySelectorAll("main a")].filter((a) => /^\s*javascript:/i.test(a.getAttribute("href") ?? "")).length,
      flag: window.__xss,
    }));
    if (hostile.img || hostile.svg || hostile.scripts || hostile.iframes || hostile.jsLinks || hostile.flag !== undefined) throw new Error(`${label}: hostile markup became live: ${JSON.stringify(hostile)}`);
  };

  // the customer's own view, and the agent's view
  await cust.page.goto(`${BASE}/app/tickets/${created.id}`);
  await cust.page.getByRole("heading", { name: XSS_SUBJECT }).waitFor(); // the literal text, angle brackets and all
  await cust.page.getByText("<script>window.__xss=2</script>", { exact: false }).first().waitFor();
  await inert(cust.page, "customer ticket view");
  await agent.page.goto(`${BASE}/app/tickets/${created.id}`);
  await agent.page.getByRole("heading", { name: XSS_SUBJECT }).waitFor();
  await inert(agent.page, "agent ticket view");

  // a reply written by staff, shown to the customer
  await agent.page.getByLabel("Reply").fill(XSS_REPLY);
  await agent.page.getByRole("button", { name: "Send reply" }).click();
  await agent.page.getByText("click me", { exact: false }).first().waitFor();
  await inert(agent.page, "agent after replying");
  await cust.page.reload();
  await cust.page.getByText("click me", { exact: false }).first().waitFor();
  await inert(cust.page, "customer reading the reply");

  // the list pages
  await cust.page.goto(`${BASE}/app/tickets`);
  await cust.page.getByText("<b>bold?</b>", { exact: false }).first().waitFor();
  await inert(cust.page, "customer ticket list");
  await agent.page.goto(`${BASE}/app/tickets`);
  await agent.page.getByText("<b>bold?</b>", { exact: false }).first().waitFor();
  await inert(agent.page, "agent ticket list");

  // the assistant chat (the question is echoed back, and may be quoted in answers)
  await cust.page.goto(`${BASE}/app/assistant`);
  await cust.page.getByLabel("Your question").fill(`Hello <img src=x onerror="window.__xss=6"> what is a refund?`);
  await cust.page.getByRole("button", { name: "Ask" }).click();
  await cust.page.getByRole("log").getByText("what is a refund?", { exact: false }).first().waitFor({ timeout: 30000 });
  await cust.page.waitForTimeout(1500);
  await inert(cust.page, "assistant chat");
  if (dialogs !== 0) throw new Error(`${dialogs} alert/confirm dialog(s) fired`);
});


// ---------------- Knowledge gaps (Phase 11) ----------------
await step("KNOWLEDGE GAPS: refused questions reach the admin grouped by topic (as plain text); 'Try it now' re-checks one; 'Mark resolved' moves it", async () => {
  // a second refused question that carries hostile markup: the admin must see it as text
  const HOSTILE = `<img src=x onerror="window.__xss=7"> Do you sell telescopes for astronomy?`;
  // wait for a NEW refusal (earlier ones are already on screen), so the signal is saved before the admin looks
  const refusals = cust.page.getByRole("log").getByText(/couldn.t find (a reliable answer|an answer)/); // a refusal, or a ticket offered after the miss
  const before = await refusals.count();
  await ask(cust.page, HOSTILE);
  for (let i = 0; (await refusals.count()) <= before; i++) { if (i > 60) throw new Error("no refusal for the hostile question"); await cust.page.waitForTimeout(500); }

  const p = admin.page;
  await p.goto(`${BASE}/app/analytics`);
  await p.getByRole("navigation", { name: "Analytics sections" }).getByRole("link", { name: "Knowledge gaps" }).click();
  await p.waitForURL(/\/app\/analytics\/gaps$/);
  const france = p.getByRole("article").filter({ has: p.getByRole("heading", { name: /capital of France/ }) });
  await france.waitFor();
  await france.getByText(/Asked (once|\d+ times)/).waitFor();
  const hostile = p.getByRole("article").filter({ has: p.getByRole("heading", { name: /telescopes/ }) });
  await hostile.getByRole("heading", { name: /<img src=x/ }).waitFor(); // the literal text, angle brackets and all
  const live = await p.evaluate(() => ({ img: document.querySelectorAll("main img[src='x']").length, flag: window.__xss }));
  if (live.img || live.flag !== undefined) throw new Error(`hostile markup became live on the gaps page: ${JSON.stringify(live)}`);

  await france.getByRole("button", { name: /^Try it now/ }).click();
  await france.getByText(/Still not answered|Answered now|clarifying question/).waitFor({ timeout: 30000 });
  if (!(await france.getByText(/Still not answered/).count())) throw new Error("the France question unexpectedly got an answer from the documents");
  await shot(p, "18b-knowledge-gaps");

  await france.getByRole("button", { name: "Mark resolved" }).click();
  await france.waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Resolved", exact: true }).click();
  await p.getByRole("article").filter({ has: p.getByRole("heading", { name: /capital of France/ }) }).getByRole("button", { name: "Reopen" }).waitFor();
  const [sw, cw] = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  if (sw > cw + 1) throw new Error(`horizontal scroll ${sw} > ${cw}`);
});

// ---------------- Website chat widget (Phase 12) ----------------
// The "customer website" is served from localhost:${SITE_A} while the app is on 127.0.0.1:3100: different SITES, so the chat iframe is
// genuinely cross-site (no cookies reach it). 127.0.0.1:${SITE_B} is a second website that is NOT on the allowed list.
await step("WEBSITE WIDGET: admin turns it on for one website; a visitor there opens the chat, asks (cross-site, no cookies), gets sourced answers; a refusal points to the portal; the chat remembers them; Esc/close work; phones get a full-screen panel", async () => {
  const http = await import("node:http");
  const slug = await admin.page.evaluate(async () => (await (await fetch("/api/org")).json()).slug);
  // earlier steps deleted every document: the visitor needs something to be answered from
  await admin.page.goto(`${BASE}/app/knowledge`);
  await admin.page.getByLabel(/^File\b/).setInputFiles(await pdfFile("warranty-guide.pdf", ["WARRANTY\nAll hardware carries a two year limited warranty covering defects."]));
  await admin.page.getByLabel(/^Title/).fill("Warranty Guide");
  await admin.page.getByRole("button", { name: "Upload", exact: true }).click();
  await admin.page.getByText("Uploaded “Warranty Guide”").waitFor();
  await rowOf(admin.page, "Warranty Guide").getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });

  const html = (body) => `<!doctype html><html><head><title>Customer website</title></head><body><h1>Customer website</h1>${body}</body></html>`;
  const script = `<script src="${BASE}/widget.js" data-org="${slug}" async></script>`;
  const serve = (port, routes) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(routes[req.url] ?? routes["/"]); });
    srv.listen(port, () => resolve(srv));
  });
  const sites = [await serve(SITE_A, { "/": html(script) }), await serve(SITE_B, { "/": html(script), "/raw": html(`<iframe id="raw" src="${BASE}/embed/${slug}" width="380" height="600"></iframe>`) })];
  const visitorCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    // --- admin: validation first, then turn it on
    const a = admin.page;
    await a.goto(`${BASE}/app/settings`);
    await a.getByRole("heading", { name: "Website chat widget" }).waitFor();
    await a.getByLabel("Show the chat on my website").check();
    const sitesBox = a.getByLabel("Websites allowed to show it");
    await sitesBox.fill(`http://localhost:${SITE_A}/page`);
    await a.getByText(/no page path/).waitFor();
    if (!(await a.getByRole("button", { name: "Save widget settings" }).isDisabled())) throw new Error("Save should be disabled while a website address is invalid");
    await sitesBox.fill(`http://localhost:${SITE_A}`);
    await a.getByLabel("Accent colour").fill("#0f766e");
    await a.getByRole("button", { name: "Save widget settings" }).click();
    await a.getByText("Saved. The chat button appears on the listed websites.").waitFor();
    await a.getByLabel("Widget code").waitFor();
    if (!(await a.getByLabel("Widget code").inputValue()).includes(`data-org="${slug}"`)) throw new Error("the embed code does not name this company");

    // --- the framing rule, as the browser receives it
    const embed = await a.request.get(`${BASE}/embed/${slug}`);
    const csp = embed.headers()["content-security-policy"] ?? "";
    if (!new RegExp(`frame-ancestors http://localhost:${SITE_A}(;|$)`).test(csp) || embed.headers()["x-frame-options"]) throw new Error(`embed page framing headers wrong: csp=${csp} xfo=${embed.headers()["x-frame-options"]}`);
    const unknown = await a.request.get(`${BASE}/embed/no-such-company`);
    if (!/frame-ancestors 'none'/.test(unknown.headers()["content-security-policy"] ?? "")) throw new Error("an unknown company's chat page must not be frameable");
    const login = await a.request.get(`${BASE}/login`);
    if (login.headers()["x-frame-options"] !== "DENY" || !/frame-ancestors 'none'/.test(login.headers()["content-security-policy"] ?? "")) throw new Error("normal pages must stay unframeable");

    // --- the visitor on the allowed website
    const vp = await visitorCtx.newPage();
    vp.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(`[visitor] console: ${m.text()}`); });
    vp.on("pageerror", (e) => problems.push(`[visitor] pageerror: ${e.message}`));
    vp.on("response", (r) => { if (r.status() >= 500) problems.push(`[visitor] ${r.status()} ${r.url()}`); });
    await vp.goto(`http://localhost:${SITE_A}/`);
    const openBtn = vp.getByRole("button", { name: "Open chat" });
    await openBtn.waitFor({ timeout: 15000 });
    if ((await vp.locator("iframe").count()) !== 0) throw new Error("the chat must not load before the visitor opens it");
    await openBtn.click();
    const chat = vp.frameLocator('iframe[title^="Chat with"]');
    await chat.getByRole("heading", { name: `Acme ${run}` }).waitFor({ timeout: 15000 });
    await chat.getByText("How can I help?").waitFor();
    await chat.getByRole("group", { name: "Suggested questions" }).getByRole("button", { name: "What warranty covers hardware defects?" }).click();
    await chat.getByText("Sources", { exact: true }).waitFor({ timeout: 30000 });
    await chat.getByLabel("source 1").first().click();
    await chat.getByText(/two year limited warranty/).last().waitFor();
    await chat.getByRole("button", { name: "Helpful", exact: true }).last().click();
    await chat.getByText("Thanks for the feedback.").waitFor();
    await shot(vp, "19-widget-answer");

    // a refusal: no "send to our team" form for guests, a link to the portal instead; and a ticket request creates nothing
    const ask2 = async (text) => { await chat.getByLabel("Your question").fill(text); await chat.getByRole("button", { name: "Ask", exact: true }).click(); };
    await ask2("What is the capital of France?");
    await chat.getByText(/couldn.t find a reliable answer/).waitFor({ timeout: 30000 });
    const portal = chat.getByRole("link", { name: "Contact our team" }).first();
    if ((await portal.getAttribute("href")) !== `/portal/${slug}` || (await portal.getAttribute("target")) !== "_blank") throw new Error("the refusal must link to the support portal in a new tab");
    await ask2("Please create a ticket for me, my order is broken");
    await chat.getByText(/Looking through the documentation/).waitFor({ state: "detached", timeout: 40000 });
    if ((await chat.getByRole("button", { name: "Create request" }).count()) + (await chat.getByRole("button", { name: /connect me with a person/ }).count()) !== 0) throw new Error("a website visitor must never get a ticket confirmation card");
    await shot(vp, "19b-widget-refusal");

    // cross-site: the chat works with NO session cookie; the guest token lives in the iframe's own storage
    const cookies = await visitorCtx.cookies(BASE);
    if (cookies.some((c) => c.name === "sf_session")) throw new Error("a guest must not receive a session cookie");
    const frame = vp.frames().find((f) => f.url().startsWith(`${BASE}/embed/`));
    const keys = await frame.evaluate(() => Object.keys(localStorage));
    if (!keys.includes(`sf_guest_${slug}`)) throw new Error(`guest token not stored in the chat iframe (keys: ${keys})`);
    const token = await frame.evaluate((k) => JSON.parse(localStorage.getItem(k)).token, `sf_guest_${slug}`);

    // remembers the visitor after a reload
    await vp.reload();
    await vp.getByRole("button", { name: "Open chat" }).click();
    await vp.frameLocator('iframe[title^="Chat with"]').getByText("What is the capital of France?").first().waitFor({ timeout: 15000 });

    // close from inside, Esc from the page, and the button reflects the state
    await vp.frameLocator('iframe[title^="Chat with"]').getByRole("button", { name: "Close chat" }).click();
    await vp.getByRole("button", { name: "Open chat" }).waitFor();
    await vp.getByRole("button", { name: "Open chat" }).click();
    await vp.getByRole("button", { name: "Close chat" }).waitFor();
    await vp.keyboard.press("Escape");
    await vp.getByRole("button", { name: "Open chat" }).waitFor();

    // phones: the panel fills the screen
    await vp.setViewportSize({ width: 375, height: 700 });
    await vp.getByRole("button", { name: "Open chat" }).click();
    await vp.locator("iframe").waitFor();
    const box = await vp.locator("iframe").boundingBox();
    if (!box || box.width < 370 || box.height < 690) throw new Error(`the panel should fill a 375x700 phone, got ${JSON.stringify(box)}`);
    await shot(vp, "19c-widget-phone");

    // --- the built-in demo page works as a stand-in website once this dashboard's own address is on the list (an admin testing it
    //     in the same browser still acts as a guest there: the bearer token beats the admin's cookie)
    await a.goto(`${BASE}/app/settings`);
    await a.getByLabel("Websites allowed to show it").fill(`http://localhost:${SITE_A}\n${BASE}`);
    await a.getByRole("button", { name: "Save widget settings" }).click();
    await a.getByText("Saved. The chat button appears on the listed websites.").waitFor();
    if ((await a.getByRole("link", { name: "demo page" }).getAttribute("href")) !== `/widget-demo/${slug}`) throw new Error("Settings should link to the demo page");
    await a.goto(`${BASE}/widget-demo/${slug}`);
    await a.getByRole("button", { name: "Open chat" }).click();
    await a.frameLocator('iframe[title^="Chat with"]').getByText("How can I help?").waitFor({ timeout: 15000 });
    await shot(a, "19d-widget-demo-page");
    if (await a.getByText("Your company website").count() === 0) throw new Error("demo page did not render");

    // --- a website that is NOT on the list gets no button, and the browser refuses to frame the chat there
    const blockedCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const bp = await blockedCtx.newPage();
      await bp.goto(`http://127.0.0.1:${SITE_B}/`);
      await bp.waitForTimeout(2500);
      if ((await bp.getByRole("button", { name: "Open chat" }).count()) !== 0) throw new Error("a website that is not on the list must get no chat button");
      await bp.goto(`http://127.0.0.1:${SITE_B}/raw`); // someone embeds the chat page by hand, bypassing the loader
      await bp.waitForTimeout(3000);
      if (bp.frames().some((f) => f.url().startsWith(`${BASE}/embed/`))) throw new Error("the browser showed the chat inside a website that is not allowed to frame it");
    } finally { await blockedCtx.close(); }

    // --- the admin sees it: usage today and the website-chat count; then switching it off stops everything at once
    await a.goto(`${BASE}/app/settings`);
    await a.getByText(/Used today: [1-9]\d* of 200/).waitFor();
    await a.goto(`${BASE}/app/analytics`);
    await a.getByText(/\d+ from the website chat/).waitFor();
    await a.goto(`${BASE}/app/settings`);
    await a.getByLabel("Show the chat on my website").uncheck();
    await a.getByRole("button", { name: "Save widget settings" }).click();
    await a.getByText("Saved. The chat button is switched off.").waitFor();
    const dead = await a.request.post(`${BASE}/api/assistant/messages`, { headers: { authorization: `Bearer ${token}`, origin: BASE }, data: { text: "are you still there?" } });
    const deadBody = await dead.json();
    if (dead.status() !== 403 || deadBody.error?.code !== "WIDGET_UNAVAILABLE") throw new Error(`a guest session must stop working when the widget is off: ${dead.status()} ${JSON.stringify(deadBody)}`);
    await vp.setViewportSize({ width: 1280, height: 800 });
    // the loader's config is cached for up to 15 s (HTTP cache + server cache): the button must be gone shortly after that
    let gone = false;
    for (let i = 0; i < 12 && !gone; i++) {
      await vp.goto(`http://localhost:${SITE_A}/`);
      await vp.waitForTimeout(1500);
      gone = (await vp.getByRole("button", { name: /chat/i }).count()) === 0;
    }
    if (!gone) throw new Error("the chat button should be gone within ~20 s of switching the widget off");
  } finally {
    await visitorCtx.close();
    await Promise.all(sites.map((srv) => new Promise((r) => srv.close(r))));
  }
});

await step("SECURITY: pages carry the baseline security headers (nosniff, no framing, strict referrer, no powerful features)", async () => {
  for (const url of [`${BASE}/login`, `${BASE}/`]) {
    const res = await admin.page.request.get(url);
    const h = res.headers();
    if (h["x-content-type-options"] !== "nosniff") throw new Error(`${url}: nosniff missing`);
    if (h["x-frame-options"] !== "DENY") throw new Error(`${url}: frame protection missing`);
    if (!/strict-origin/.test(h["referrer-policy"] ?? "")) throw new Error(`${url}: referrer policy missing`);
    if (!/camera=\(\)/.test(h["permissions-policy"] ?? "")) throw new Error(`${url}: permissions policy missing`);
    if (!/frame-ancestors 'none'/.test(h["content-security-policy"] ?? "") || !/object-src 'none'/.test(h["content-security-policy"] ?? "")) throw new Error(`${url}: CSP missing`);
    if (h["x-powered-by"]) throw new Error(`${url}: x-powered-by leaks the framework`);
  }
});

await step("sign out ends the session; protected pages redirect to /login", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/app/tickets`);
  await p.getByRole("button", { name: "Sign out" }).click();
  await p.waitForURL(`${BASE}/login`);
  await p.goto(`${BASE}/app/tickets`);
  await p.waitForURL(`${BASE}/login`);
});

await step("wrong password shows a readable error", async () => {
  const p = cust.page;
  await p.goto(`${BASE}/login`);
  await p.getByLabel("Email").fill(`carol-${run}@example.com`);
  await p.getByLabel("Password").fill("not-the-password");
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.getByRole("alert").filter({ hasText: "Invalid email or password" }).waitFor();
  await shot(p, "10-login-error");
});

await step("EMAIL: a customer can switch the reply emails off and on again, and the choice survives a reload", async () => {
  const { page: p } = await newUser("prefs");
  await p.goto(`${BASE}/login`);
  await p.getByLabel("Email").fill(`carol-${run}@example.com`);
  await p.getByLabel("Password").fill(PW);
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  await p.goto(`${BASE}/app/notifications`);
  const box = p.getByLabel(/Email me when support replies/);
  await box.waitFor();
  if (!(await box.isChecked())) throw new Error("should start on");
  const saved = () => p.waitForResponse(r => r.url().includes("/api/auth/me") && r.request().method() === "PATCH" && r.status() === 204);
  await Promise.all([saved(), box.uncheck()]);
  await p.reload();
  await p.getByLabel(/Email me when support replies/).waitFor();
  if (await p.getByLabel(/Email me when support replies/).isChecked()) throw new Error("the choice was not saved");
  await Promise.all([saved(), p.getByLabel(/Email me when support replies/).check()]);
  await p.reload();
  await p.getByLabel(/Email me when support replies/).waitFor();
  if (!(await p.getByLabel(/Email me when support replies/).isChecked())) throw new Error("turning it back on was not saved");
  // staff never see this switch
  await agent.page.goto(`${BASE}/app/notifications`);
  await agent.page.getByRole("heading", { name: "Notifications" }).waitFor();
  if (await agent.page.getByLabel(/Email me when support replies/).count()) throw new Error("staff were shown the customer email switch");
});

await step("EMAIL: forgot password end to end: the link arrives by email, sets a new password, the old one stops working", async () => {
  const { page: p } = await newUser("reset");
  const email = `carol-${run}@example.com`, NEWPW = "a-brand-new-password-9";
  await p.goto(`${BASE}/forgot-password`);
  await p.getByLabel("Email").fill(email);
  await p.getByRole("button", { name: "Send reset link" }).click();
  await p.getByText(/reset link is on its way/).waitFor();
  if (await p.getByText(/open your reset link/).count()) throw new Error("the page exposed the reset token");
  const m = await mailTo(email, /Reset your SupportFlow password/);
  await p.goto(linkIn(m, "/reset-password"));
  await p.getByLabel("New password").fill(NEWPW);
  await p.getByRole("button", { name: "Set new password" }).click();
  await p.getByText("Password updated").waitFor();
  await p.goto(`${BASE}/login`);
  await p.getByLabel("Email").fill(email);
  await p.getByLabel("Password").fill(NEWPW);
  await p.getByRole("button", { name: "Sign in" }).click();
  await p.waitForURL(`${BASE}/app/assistant`);
  const before = mails().length;
  const q = await newUser("unknown");
  await q.page.goto(`${BASE}/forgot-password`);
  await q.page.getByLabel("Email").fill(`nobody-${run}@example.com`);
  await q.page.getByRole("button", { name: "Send reset link" }).click();
  await q.page.getByText(/reset link is on its way/).waitFor(); // same message for an unknown address
  await q.page.waitForTimeout(1200);
  if (mails().length !== before) throw new Error("an email was sent to an address with no account");
});

// ---- mobile layout check (375px): no horizontal scroll on key pages
const mob = await browser.newContext({ viewport: { width: 375, height: 800 } });
const mp = await mob.newPage();
await mp.goto(`${BASE}/login`);
await mp.getByLabel("Email").fill(`alice-${run}@example.com`);
await mp.getByLabel("Password").fill(PW);
await mp.getByRole("button", { name: "Sign in" }).click();
await mp.waitForURL(`${BASE}/app`);
for (const [name, path] of [["dashboard", "/app"], ["tickets", "/app/tickets"], ["ticket", new URL(ticketUrl).pathname], ["team", "/app/team"], ["knowledge gaps", "/app/analytics/gaps"], ["settings (widget card)", "/app/settings"]]) {
  await step(`mobile 375px: ${name} has no horizontal scroll`, async () => {
    await mp.goto(BASE + path);
    await mp.waitForTimeout(900);
    const [sw, cw] = await mp.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    if (sw > cw + 1) throw new Error(`scrollWidth ${sw} > ${cw}`);
    await shot(mp, `m-${name}`);
  });
}

await step("no console errors, page errors or 5xx responses during the whole journey", async () => {
  if (problems.length) throw new Error(problems.slice(0, 5).join(" | "));
});
await browser.close();
const failed = results.filter(r => r[0] === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
