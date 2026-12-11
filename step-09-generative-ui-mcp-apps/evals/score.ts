// Pure scoring for the retrieval question set. No I/O, no Cloudflare imports,
// so the CI script, the real-model script and tests all rank and score the same way.

export type Expect = { document: string; line: number }[] | "abstain";
export type Question = { company: "shared" | "enterprise"; question: string; expect: Expect };
export type Candidate = { document: string; line: number; similarity: number };
export type Floors = { foundInTopThree: number; abstainedCorrectly: number };

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Best `k` passages by similarity, like ORDER BY embedding <=> q LIMIT k. */
export function rank(scored: Candidate[], k: number): Candidate[] {
  return [...scored].sort((x, y) => y.similarity - x.similarity).slice(0, k);
}

export type Outcome = { question: string; kind: "answerable" | "off-topic"; pass: boolean; top: Candidate | undefined };

/** What the tool would do: keep top-k above the threshold; empty means it abstains. */
export function judge(q: Question, topK: Candidate[], threshold: number): Outcome {
  const kept = topK.filter((c) => c.similarity >= threshold);
  if (q.expect === "abstain") return { question: q.question, kind: "off-topic", pass: kept.length === 0, top: topK[0] };
  const pass = kept.some((c) => (q.expect as { document: string; line: number }[]).some((e) => e.document === c.document && e.line === c.line));
  return { question: q.question, kind: "answerable", pass, top: topK[0] };
}

export type Score = { found: number; answerable: number; abstained: number; offTopic: number };

export function score(outcomes: Outcome[]): Score {
  const a = outcomes.filter((o) => o.kind === "answerable");
  const o = outcomes.filter((x) => x.kind === "off-topic");
  return { found: a.filter((x) => x.pass).length, answerable: a.length, abstained: o.filter((x) => x.pass).length, offTopic: o.length };
}

export function meetsFloors(s: Score, floors: Floors): boolean {
  return s.found >= floors.foundInTopThree && s.abstained >= floors.abstainedCorrectly;
}
