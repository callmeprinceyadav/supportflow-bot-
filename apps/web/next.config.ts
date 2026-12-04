import type { NextConfig } from "next";

const apiUrl = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4100";

const config: NextConfig = {
  // NEXT_DIST_DIR lets a second, isolated build live next to the normal one (the browser e2e stack uses ".next-e2e").
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The browser only ever talks to the Next.js origin. Next forwards /api/* to
  // Express, so the session cookie is same-site (no CORS, simpler CSRF story).
  // NOTE: the destination is fixed at BUILD time (it is written into the routes manifest). Setting API_INTERNAL_URL only when
  // STARTING the server changes server-side fetches but NOT this proxy, so build with the API_INTERNAL_URL you will run with.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }];
  },
  transpilePackages: ["@supportflow/shared"],
  poweredByHeader: false,
  // Baseline browser security headers for every page.
  //  - nosniff            : the browser must not guess a file's type (stops uploaded/served data being run as script)
  //  - frame protection   : no other site may embed these pages (clickjacking)
  //  - referrer policy    : don't leak full URLs (ticket ids) to other sites
  //  - permissions policy : the app needs no camera, microphone or location
  // NOT here yet: a script-src policy (needs nonces) and HSTS (only valid over HTTPS,
  // so it belongs on the HTTPS-terminating proxy). See docs/security.md.
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        // CSP without a script-src: Next's inline bootstrap scripts need nonces (not done yet), so scripts are not restricted here.
        // These directives are the ones that work without nonces: no plugins, no <base> hijack, forms only to ourselves, no framing.
        { key: "Content-Security-Policy", value: "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
      ],
    }];
  },
};

export default config;
