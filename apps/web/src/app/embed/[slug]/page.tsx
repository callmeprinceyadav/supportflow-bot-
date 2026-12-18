import type { Metadata } from "next";
import { EmbedChat } from "@/components/embed-chat";
import { getEmbedConfig } from "@/lib/server-session";

// The chat that appears inside the widget's iframe on a customer's website. Which websites may show it is decided in src/proxy.ts.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Chat", robots: { index: false, follow: false } };

export default async function EmbedPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <EmbedChat slug={slug} config={await getEmbedConfig(slug.toLowerCase())} />;
}
