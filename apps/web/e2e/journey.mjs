import { chromium } from "playwright-core";
import fs from "node:fs";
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
  catch (e) { results.push(["FAIL", name]); console.log("FAIL", name, "->", String(e.message).split("\n")[0]); }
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
    const expected = [[401, /^\/api\/auth\/login$/], [403, /^\/api\/(org\/members|dashboard\/admin|knowledge\/documents|analytics\/overview)$/], [404, /^\/api\/tickets\/[0-9a-f-]{36}$/], [415, /^\/api\/knowledge\/documents$/], [409, /^\/api\/knowledge\/documents$/]];
    if (s >= 400 && !expected.some(([c, re]) => c === s && re.test(path))) problems.push(`[${label}] unexpected ${s} ${path}`);
  });
  return { ctx, page };
}
const SHOTS = process.env.E2E_SHOTS ?? "e2e/shots"; fs.mkdirSync(SHOTS, { recursive: true });
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

const admin = await newUser("admin"), cust = await newUser("customer"), agent = await newUser("agent");
let portalUrl, inviteUrl, ticketUrl;
const PW = "correct-horse-battery";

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

await step("admin invites an agent and gets a one-time link", async () => {
  const p = admin.page;
  await p.goto(`${BASE}/app/team`);
  await p.getByLabel("Email").fill(`agent-${run}@example.com`);
  await p.getByRole("button", { name: "Create invitation" }).click();
  inviteUrl = await p.getByLabel("Invitation link").inputValue();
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
  await p.getByRole("heading", { name: "Knowledge base" }).waitFor();
  await p.getByLabel(/PDF file/).setInputFiles(refundPdf); // the SAME bytes are re-used below to test duplicate detection
  await p.getByLabel(/^Title/).fill("Refund Policy");
  await p.getByLabel(/^Category/).fill("Billing");
  await p.getByRole("button", { name: "Upload" }).click();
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
  await p.getByLabel(/PDF file/).setInputFiles({ name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("just some text, definitely not a PDF") });
  await p.getByRole("button", { name: "Upload" }).click();
  await p.getByRole("alert").filter({ hasText: "does not look like a PDF" }).waitFor();
});

await step("a non-PDF extension is stopped in the browser before uploading", async () => {
  const p = admin.page;
  await p.getByLabel(/PDF file/).setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
  await p.getByRole("button", { name: "Upload" }).click();
  await p.getByRole("alert").filter({ hasText: "Only PDF files are supported" }).waitFor();
});

await step("uploading the exact same file again is refused as a duplicate", async () => {
  const p = admin.page;
  await p.getByLabel(/PDF file/).setInputFiles({ ...refundPdf, name: "copy-with-another-name.pdf" }); // same bytes, different filename
  await p.getByRole("button", { name: "Upload" }).click();
  await p.getByRole("alert").filter({ hasText: "already in your knowledge base" }).waitFor();
});

await step("a scanned (no-text) PDF ends Failed with an explanation and a Retry button", async () => {
  const p = admin.page;
  await p.getByLabel(/PDF file/).setInputFiles({ name: "scanned.pdf", mimeType: "application/pdf", buffer: await makeBlankPdf(2) });
  await p.getByRole("button", { name: "Upload" }).click();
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
    if ((await p.evaluate(async () => (await fetch("/api/analytics/overview")).status)) !== 403) throw new Error("API did not refuse");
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

// ---- mobile layout check (375px): no horizontal scroll on key pages
const mob = await browser.newContext({ viewport: { width: 375, height: 800 } });
const mp = await mob.newPage();
await mp.goto(`${BASE}/login`);
await mp.getByLabel("Email").fill(`alice-${run}@example.com`);
await mp.getByLabel("Password").fill(PW);
await mp.getByRole("button", { name: "Sign in" }).click();
await mp.waitForURL(`${BASE}/app`);
for (const [name, path] of [["dashboard", "/app"], ["tickets", "/app/tickets"], ["ticket", new URL(ticketUrl).pathname], ["team", "/app/team"]]) {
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
