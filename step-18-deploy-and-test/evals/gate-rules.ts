// The release gate's rules, with no I/O so test/config.test.ts can check them. evals/gate.ts reads the files.

/** The manual gate when the tools are the same as step 17's: reads, a search, a refusal and a declined write. */
export const GATE_CASES = ["E01", "E04", "E08", "E14", "E16", "E17", "E19", "E21", "E26", "E28"];

export type Definitions = { tools: { name: string }[]; widgets: { uri: string }[] };

/**
 * Whether two records of what a client sees (evals/tools*.json) are the same: tool names, titles, descriptions,
 * schemas, annotations and _meta, and the widgets' listings and _meta. The order of keys and of the lists is ignored.
 */
export function sameDefinitions(a: Definitions, b: Definitions): boolean {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, v]) => [k, sorted(v)]));
  };
  const canonical = ({ tools, widgets }: Definitions) => {
    const by = <T>(list: T[], key: (item: T) => string) => [...list].sort((x, y) => (key(x) < key(y) ? -1 : 1));
    return JSON.stringify(sorted({ tools: by(tools, (t) => t.name), widgets: by(widgets, (w) => w.uri) }));
  };
  return canonical(a) === canonical(b);
}

/** evals/release.json: what a person saw when they ran the prompts by hand against staging. */
export type ManualRecord = { date: string; app: string; commit: string; results: { id: string; pass: boolean }[] };

/** What is wrong with a manual record. Empty when it clears the gate. */
export function manualProblems(record: ManualRecord, allIds: string[], toolsMatchStep17: boolean): string[] {
  const found: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date ?? "")) found.push("date must be YYYY-MM-DD");
  if (!record.app?.trim()) found.push("app is missing");
  if (!/^[0-9a-f]{7,40}$/.test(record.commit ?? "")) found.push("commit must be the hash of the commit tested on staging");
  const passed = new Map((record.results ?? []).map((r) => [r.id, r.pass]));
  for (const id of toolsMatchStep17 ? GATE_CASES : allIds) {
    if (!passed.has(id)) found.push(`${id} was not run`);
    else if (passed.get(id) !== true) found.push(`${id} failed`);
  }
  for (const [id, pass] of passed) if (pass !== true && !found.includes(`${id} failed`)) found.push(`${id} failed`);
  return found;
}
