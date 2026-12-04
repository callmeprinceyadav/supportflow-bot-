// Tiny dependency-free server that renders the project's docs (including the Mermaid flow diagrams) in a browser.
//   npm run docs                      -> http://127.0.0.1:8092/       (DOCS_PORT / DOCS_HOST override)
// It is separate from the app (own process, own port) and serves only the *.md files in docs/ plus README.md, read-only.
// Diagrams are drawn in the browser by Mermaid, loaded from jsDelivr (pinned version): the page needs internet access to draw them.
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const port = Number(process.env.DOCS_PORT ?? 8092);
const host = process.env.DOCS_HOST ?? "127.0.0.1";
const MERMAID = "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs";

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, t, href) => (/^(https?:\/\/|#|\/)/.test(href) ? `<a href="${href}">${t}</a>` : t));

/** Minimal Markdown: headings, paragraphs, lists, tables, fenced code, ```mermaid blocks. Enough for this repo's docs. */
function render(md) {
  const lines = md.split("\n"), out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = /^```(\w*)/.exec(l);
    if (fence) {
      const body = []; while (++i < lines.length && !lines[i].startsWith("```")) body.push(lines[i]);
      out.push(fence[1] === "mermaid" ? `<pre class="mermaid">${esc(body.join("\n"))}</pre>` : `<pre><code>${esc(body.join("\n"))}</code></pre>`);
    } else if (/^#{1,4} /.test(l)) {
      const n = /^#+/.exec(l)[0].length, text = l.slice(n + 1);
      out.push(`<h${n} id="${text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}">${inline(text)}</h${n}>`);
    } else if (/^\|.*\|\s*$/.test(l) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? "")) {
      const cells = (r) => r.trim().slice(1, -1).split("|").map((c) => inline(c.trim()));
      const rows = []; i += 2; rows.push(cells(l)); const head = rows.shift();
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++])); i--;
      out.push(`<div class="t"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
    } else if (/^\s*[-*] /.test(l)) {
      const items = []; while (i < lines.length && /^\s*[-*] /.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*[-*] /, ""))}</li>`); i--;
      out.push(`<ul>${items.join("")}</ul>`);
    } else if (/^\d+\. /.test(l)) {
      const items = []; while (i < lines.length && /^\d+\. /.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\d+\. /, ""))}</li>`); i--;
      out.push(`<ol>${items.join("")}</ol>`);
    } else if (l.trim()) {
      const para = [l]; while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#|```|\||\s*[-*] |\d+\. )/.test(lines[i + 1])) para.push(lines[++i]);
      out.push(`<p>${inline(para.join(" "))}</p>`);
    }
  }
  return out.join("\n");
}

const page = (title, nav, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--bg:#fff;--fg:#1c2330;--mut:#5b6575;--line:#dfe3ea;--card:#f6f8fb;--acc:#2457d6}
@media(prefers-color-scheme:dark){:root{--bg:#10141b;--fg:#e6e9ef;--mut:#9aa4b2;--line:#2a3140;--card:#171c26;--acc:#7da2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,sans-serif}
header{border-bottom:1px solid var(--line);padding:12px 16px;display:flex;gap:16px;flex-wrap:wrap;align-items:center}
header b{margin-right:8px}a{color:var(--acc)}main{max-width:980px;margin:0 auto;padding:16px}
h1,h2,h3{line-height:1.25}h2{margin-top:2.2em;border-top:1px solid var(--line);padding-top:1em}
pre.mermaid{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;text-align:center}
pre:not(.mermaid){background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto}
code{background:var(--card);padding:1px 5px;border-radius:4px;font-size:.92em}pre code{background:none;padding:0}
.t{overflow:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}th{background:var(--card)}
</style></head><body><header><b>SupportFlow AI docs</b>${nav}</header><main>${body}</main>
<script type="module">import m from "${MERMAID}";const d=matchMedia("(prefers-color-scheme: dark)").matches;
m.initialize({startOnLoad:false,theme:d?"dark":"default",securityLevel:"strict"});
try{await m.run({querySelector:"pre.mermaid"})}catch(e){document.querySelectorAll("pre.mermaid:not([data-processed])").forEach(p=>p.insertAdjacentHTML("beforebegin",'<p style="color:#c0392b">Diagram could not be drawn (is the browser online? Mermaid loads from jsDelivr). Source shown below.</p>'))}</script>
</body></html>`;

const docNames = () => ["README", ...readdirSync(path.join(root, "docs")).filter((f) => /^[a-z0-9-]+\.md$/.test(f)).map((f) => f.slice(0, -3))];
const fileFor = (name) => (name === "README" ? path.join(root, "README.md") : path.join(root, "docs", `${name}.md`));
const nav = () => `<a href="/">Home</a>${docNames().map((n) => `<a href="/docs/${n}">${n}</a>`).join("")}`;

export const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const send = (code, type, body) => { res.writeHead(code, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-cache", "content-security-policy": `default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src https://cdn.jsdelivr.net; img-src data:` }); res.end(body); };
  if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "method not allowed");
  if (url.pathname === "/health") return send(200, "application/json", '{"ok":true}');
  if (url.pathname === "/") {
    return send(200, "text/html; charset=utf-8", page("SupportFlow AI docs", nav(), `<h1>SupportFlow AI docs</h1><p>Start with <a href="/flows">the flow diagrams</a>.</p><ul>${docNames().map((n) => `<li><a href="/docs/${n}">${n}</a></li>`).join("")}</ul>`));
  }
  const m = url.pathname === "/flows" ? ["", "flows"] : /^\/docs\/([A-Za-z0-9-]+)$/.exec(url.pathname);
  if (m && docNames().includes(m[1])) return send(200, "text/html; charset=utf-8", page(m[1], nav(), render(readFileSync(fileFor(m[1]), "utf8"))));
  send(404, "text/html; charset=utf-8", page("Not found", nav(), "<h1>Not found</h1>"));
});

if (import.meta.filename === process.argv[1]) {
  server.on("error", (e) => { console.error(e.code === "EADDRINUSE" ? `Port ${port} is already in use. Set DOCS_PORT to another port.` : e.message); process.exit(1); });
  server.listen(port, host, () => console.log(`docs: http://${host}:${port}/  (diagrams: /flows)`));
}
