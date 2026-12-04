// LIVE check against the real Gemini API (needs GEMINI_API_KEY in .env). Costs a few tokens.
//   npm run verify:gemini -w @supportflow/integrations
import { createEmbeddingProvider } from "../src/index.ts";

const { provider, isFake } = createEmbeddingProvider();
if (isFake) { console.error("No GEMINI_API_KEY set (or EMBEDDINGS_PROVIDER=fake): nothing to verify."); process.exit(2); }
console.log("model id:", provider.id);

const docs = [
  { title: "Refund policy", text: "Customers can request a full refund within 30 days of purchase." },
  { title: "Shipping", text: "Orders are dispatched by courier within two business days." },
  { title: "Passwords", text: "To reset your password, click 'Forgot password' on the sign-in page." },
];
const vectors = await provider.embedDocuments(docs);
console.log("vectors:", vectors.length, "x", vectors[0]?.length, "(expected 3 x", provider.dimensions + ")");
if (vectors.length !== 3 || vectors.some((v) => v.length !== provider.dimensions)) throw new Error("WRONG SHAPE: documents were aggregated or dimension is off");

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
let ok = true;
for (const [question, expected] of [["How do I get my money back?", 0], ["When will my parcel leave the warehouse?", 1], ["I forgot my login password", 2]] as const) {
  const q = await provider.embedQuery(question);
  const scores = vectors.map((v) => dot(q, v));
  const best = scores.indexOf(Math.max(...scores));
  console.log(`${best === expected ? "OK  " : "MISS"} "${question}" -> "${docs[best]!.title}"  scores=${scores.map((s) => s.toFixed(3)).join(", ")}`);
  ok &&= best === expected;
}
console.log(ok ? "\nGemini embeddings verified: semantic ranking works." : "\nRanking did not match expectations: investigate before trusting retrieval.");
process.exit(ok ? 0 : 1);
