/*!
 * SupportFlow chat widget loader. Put this on your website, once, before </body>:
 *
 *   <script src="https://YOUR-SUPPORTFLOW-ADDRESS/widget.js" data-org="your-company-slug" async></script>
 *
 * Optional: data-position="left" (default is right).
 *
 * What it does: asks SupportFlow whether the widget is on for this company AND whether THIS website is on its list; if both, it adds a
 * round button in the corner. The chat itself loads (in an iframe from SupportFlow) only after a visitor clicks the button, so
 * pages that include the loader make no AI requests and cost nothing until someone actually opens the chat.
 *
 * It never reads or changes your page, sets no cookies, and shows nothing at all if anything fails. No dependencies.
 */
(function () {
  "use strict";
  try {
    var script = document.currentScript;
    if (!script || !script.src) return;
    var org = String(script.getAttribute("data-org") || "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(org)) return;
    var origin = new URL(script.src, location.href).origin; // where the chat lives: the address this script was loaded from
    var side = script.getAttribute("data-position") === "left" ? "left" : "right";
    var flag = "__supportflowWidget:" + org;
    if (window[flag]) return; // included twice: one button is enough
    window[flag] = true;

    fetch(origin + "/api/embed/" + encodeURIComponent(org) + "/config", { credentials: "omit", mode: "cors" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cfg) {
        if (!cfg || !cfg.enabled) return;
        // Not on the list: show no button (the browser would refuse to display the chat here anyway).
        if (!Array.isArray(cfg.allowedOrigins) || cfg.allowedOrigins.indexOf(location.origin) === -1) return;
        mount(cfg);
      })
      .catch(function () { /* silent: a support widget must never break a page */ });

    function lum(hex) { // WCAG relative luminance of #rrggbb
      function ch(i) { var c = parseInt(hex.substr(1 + i * 2, 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
      return 0.2126 * ch(0) + 0.7152 * ch(1) + 0.0722 * ch(2);
    }
    function readable(hex) { // white or near-black text, whichever has more contrast on the accent colour (same rule as src/lib/color.ts)
      var l = lum(hex), dark = lum("#0f172a");
      return 1.05 / (l + 0.05) >= (l + 0.05) / (dark + 0.05) ? "#ffffff" : "#0f172a";
    }

    function mount(cfg) {
      var color = /^#[0-9a-fA-F]{6}$/.test(cfg.color) ? cfg.color : "#4338ca";
      var host = document.createElement("div");
      host.setAttribute("data-supportflow-widget", "");
      var root = host.attachShadow({ mode: "open" }); // the page's own CSS cannot restyle (or break) the button and panel

      var style = document.createElement("style");
      style.textContent =
        ":host{all:initial}" +
        ".btn{position:fixed;bottom:calc(20px + env(safe-area-inset-bottom,0px));" + side + ":20px;z-index:2147483000;width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;" +
        "display:flex;align-items:center;justify-content:center;box-shadow:0 6px 20px rgba(15,23,42,.3);background:" + color + ";color:" + readable(color) + "}" +
        ".btn:focus-visible{outline:3px solid " + color + ";outline-offset:3px}" +
        ".btn svg{width:26px;height:26px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}" +
        ".panel{position:fixed;bottom:calc(88px + env(safe-area-inset-bottom,0px));" + side + ":20px;z-index:2147483000;width:380px;max-width:calc(100vw - 40px);" +
        "height:min(640px,calc(100vh - 110px));height:min(640px,calc(100dvh - 110px));border-radius:16px;overflow:hidden;background:#fff;box-shadow:0 12px 40px rgba(15,23,42,.35)}" +
        ".panel[hidden]{display:none}" +
        "iframe{width:100%;height:100%;border:0;display:block;background:#fff}" +
        "@media (max-width:480px){.panel{inset:0;width:100%;max-width:none;height:100%;border-radius:0}.btn.open{display:none}}";
      root.appendChild(style);

      var panel = document.createElement("div");
      panel.className = "panel"; panel.id = "sf-panel"; panel.hidden = true;
      var btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn";
      btn.setAttribute("aria-label", "Open chat"); btn.setAttribute("aria-expanded", "false"); btn.setAttribute("aria-controls", "sf-panel");
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>'; // a constant: no page or server text goes in here
      root.appendChild(panel); root.appendChild(btn);

      var frame = null;
      function open() {
        if (!frame) { // loaded on first open, never before
          frame = document.createElement("iframe");
          frame.title = "Chat with " + String(cfg.name || "support").slice(0, 60);
          frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"); // forms: the chat sends its questions with a form (still limited to our own address by form-action)
          frame.setAttribute("allow", "");
          frame.src = origin + "/embed/" + encodeURIComponent(org);
          panel.appendChild(frame);
        }
        panel.hidden = false; btn.classList.add("open");
        btn.setAttribute("aria-expanded", "true"); btn.setAttribute("aria-label", "Close chat");
        frame.focus();
      }
      function close(returnFocus) {
        panel.hidden = true; btn.classList.remove("open");
        btn.setAttribute("aria-expanded", "false"); btn.setAttribute("aria-label", "Open chat");
        if (returnFocus) btn.focus();
      }
      btn.addEventListener("click", function () { if (panel.hidden) open(); else close(true); });
      document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !panel.hidden) close(true); });
      // The chat asks to be closed through a message; only the real iframe, from SupportFlow's own address, is believed.
      window.addEventListener("message", function (e) {
        if (frame && e.source === frame.contentWindow && e.origin === origin && e.data && e.data.type === "supportflow:close") close(true);
      });

      document.body.appendChild(host);
    }
  } catch (e) { /* silent */ }
})();
