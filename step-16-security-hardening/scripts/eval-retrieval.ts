// Scores the retrieval question set (evals/retrieval.json).
//
//   npm run eval:retrieval        real bge-m3 over the Workers AI REST API (needs .env)
//   npm run eval:retrieval:ci     the deterministic test embedder: no network, no secrets
//
// Both split policies/<company>/*.md exactly as the Worker does, embed passages and
// questions with the same model, and rank by cosine similarity in memory (the same
// ordering as the SQL's ORDER BY embedding <=> q). It prints found-in-the-top-three
// and correct abstentions, and exits 1 if either drops below the floors in the JSON.
// The real-model run also sweeps thresholds so the one in src/search/thresholds.ts
// is measured, not guessed.

import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { splitPolicy } from "../src/search/split.ts";
import { testEmbed } from "../src/search/test-embedder.ts";
import { BGE_M3_MODEL, TEST_MODEL, checkVectors } from "../src/search/vectors.ts";
import { POLICY_TOP_K, thresholdFor } from "../src/search/thresholds.ts";
import { type Floors, type Question, cosine, judge, meetsFloors, rank, score } from "../evals/score.ts";

const ci = process.argv.includes("--ci");
const model = ci ? TEST_MODEL : BGE_M3_MODEL;
const spec = JSON.parse(readFileSync("evals/retrieval.json", "utf8")) as { floors: Floors; questions: Question[] };

async function embedRest(texts: string[]): Promise<number[][]> {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) throw new Error("Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 100) {
    const batch = texts.slice(i, i + 100);
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    if (!res.ok) throw new Error(`Workers AI returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { result?: { data?: unknown } };
    out.push(...checkVectors(body.result?.data, batch.length));
  }
  return out;
}
const embedAll = async (texts: string[]) => (ci ? texts.map(testEmbed) : embedRest(texts));

// Passages per company, embedded once.
const passages = (["shared", "enterprise"] as const).flatMap((company) => {
  const dir = join("policies", company);
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort().flatMap((file) =>
    splitPolicy(basename(file, ".md"), readFileSync(join(dir, file), "utf8")).passages.map((p) => ({
      company, document: basename(file, ".md"), line: p.line, content: p.content,
    })));
});
const passageVectors = await embedAll(passages.map((p) => p.content));
const questionVectors = await embedAll(spec.questions.map((q) => q.question));

const tops = spec.questions.map((q, qi) => rank(
  passages.flatMap((p, pi) => p.company === q.company
    ? [{ document: p.document, line: p.line, similarity: cosine(questionVectors[qi]!, passageVectors[pi]!) }] : []),
  POLICY_TOP_K));

const run = (threshold: number) => {
  const outcomes = spec.questions.map((q, i) => judge(q, tops[i]!, threshold));
  return { outcomes, s: score(outcomes) };
};

const threshold = thresholdFor(model);
const { outcomes, s } = run(threshold);
console.log(`model ${model}, threshold ${threshold}\n`);
outcomes.forEach((o, i) => console.log(
  `${o.pass ? "ok  " : "FAIL"} ${spec.questions[i]!.company.padEnd(10)} top ${o.top ? `${o.top.document}:${o.top.line} ${o.top.similarity.toFixed(3)}` : "-"}  ${o.question}`));

if (!ci) {
  console.log("\nthreshold sweep (found / abstained):");
  for (let t = 0.3; t <= 0.8001; t += 0.05) {
    const r = run(t).s;
    console.log(`  ${t.toFixed(2)}  ${r.found}/${r.answerable}  ${r.abstained}/${r.offTopic}`);
  }
  const answerable = outcomes.filter((o) => o.kind === "answerable").map((o) => o.top?.similarity ?? 0);
  const offTopic = outcomes.filter((o) => o.kind === "off-topic").map((o) => o.top?.similarity ?? 0);
  console.log(`\nlowest top-1 of an answerable question: ${Math.min(...answerable).toFixed(3)}`);
  console.log(`highest top-1 of an off-topic question: ${Math.max(...offTopic).toFixed(3)}`);
}

console.log(`\nfound in top three: ${s.found}/${s.answerable}   abstained correctly: ${s.abstained}/${s.offTopic}`);
if (!meetsFloors(s, spec.floors)) {
  console.error(`Below the floors (${spec.floors.foundInTopThree} found, ${spec.floors.abstainedCorrectly} abstained).`);
  process.exit(1);
}
