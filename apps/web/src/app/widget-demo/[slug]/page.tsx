import type { Metadata } from "next";
import Script from "next/script";
import { DemoOrigin } from "@/components/demo-origin";

// A stand-in for a customer's website, for trying the chat widget without touching a real site. It is a static page: the loader
// (public/widget.js) still decides whether to show anything, using the organisation's own settings.
export const metadata: Metadata = { title: "Widget demo", robots: { index: false, follow: false } };

export default async function WidgetDemoPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const safe = /^[a-z0-9][a-z0-9-]{0,79}$/i.test(slug) ? slug.toLowerCase() : null;
  return (
    <main className="mx-auto max-w-2xl space-y-4 px-5 py-12 text-slate-800">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Demo page, not a real website</p>
      <h1 className="text-3xl font-semibold">Your company website</h1>
      <p>This page pretends to be your website so you can try the chat. If everything is set up, a round chat button appears in the bottom corner.</p>
      <div className="rounded-lg border border-slate-200 bg-white p-4 text-sm">
        <p className="font-medium">No button? Check these three things in Settings → Website chat widget:</p>
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>“Show the chat on my website” is ticked and saved.</li>
          <li>This page’s address is in the allowed websites: <DemoOrigin />.</li>
          <li>The company name in the address is right: <code>{safe ?? "(invalid)"}</code>.</li>
        </ol>
      </div>
      {safe && <Script src="/widget.js" data-org={safe} strategy="afterInteractive" />}
    </main>
  );
}
