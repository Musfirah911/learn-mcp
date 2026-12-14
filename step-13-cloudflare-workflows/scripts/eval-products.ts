// Search by words beside search by meaning, for product-code questions.
//   npm run eval:products
// Ranks the demo products (name + description, read from migration 0010) with
// bge-m3 and with a plain word match, and prints where the right product lands.
import { readFileSync } from "node:fs";
import { BGE_M3_MODEL, checkVectors } from "../src/search/vectors.ts";
import { cosine } from "../evals/score.ts";

const sql = readFileSync("db/migrations/0010_pgvector_policies.sql", "utf8");
const products = [...sql.matchAll(/^\s*\('([^']+)',\s+'([^']+)'\),?\)?\s*$/gm)].map((m) => ({ name: m[1]!, description: m[2]! }));
const questions = [
  { q: "Do you have the 650W one?", want: "Jigsaw 650W" },
  { q: "Price of the 18V?", want: "Cordless Drill 18V" },
  { q: "Anything in 115 mm?", want: "Angle Grinder 115 mm" },
];

async function embed(texts: string[]): Promise<number[][]> {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-m3`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.WORKERS_AI_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ text: texts }),
  });
  if (!res.ok) throw new Error(`Workers AI returned ${res.status}`);
  return checkVectors(((await res.json()) as { result?: { data?: unknown } }).result?.data, texts.length);
}

const pv = await embed(products.map((p) => `${p.name}. ${p.description}`));
const qv = await embed(questions.map((x) => x.q));
const tokens = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
console.log(`${products.length} products, model ${BGE_M3_MODEL}\nmeaning rank / words rank of the right product:`);
questions.forEach((x, i) => {
  const byMeaning = products.map((p, j) => ({ name: p.name, s: cosine(qv[i]!, pv[j]!) })).sort((a, b) => b.s - a.s);
  const qt = tokens(x.q).filter((t) => /\d/.test(t));
  const byWords = products.map((p) => ({ name: p.name, s: qt.filter((t) => tokens(`${p.name} ${p.description}`).includes(t)).length })).sort((a, b) => b.s - a.s);
  const r = (l: { name: string; s: number }[]) => l.findIndex((e) => e.name === x.want) + 1;
  console.log(`  "${x.q}"  meaning #${r(byMeaning)} (${byMeaning[0]!.name}, ${byMeaning[0]!.s.toFixed(2)})  words #${r(byWords)} (score ${byWords.find((e) => e.name === x.want)!.s})`);
});
