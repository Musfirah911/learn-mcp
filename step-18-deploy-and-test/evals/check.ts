// Pure checks for the tool-choice cases (cases.json). No I/O, so the dry run (a test) and run.ts share them.

export type Choice = { tool: string; args: Record<string, unknown> };
export type Case = {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  /** null: no tool fits. */
  tool: string | null;
  args: Record<string, unknown>;
  widget: string | null;
  access: "read" | "write";
  also: Choice[];
  refused?: boolean;
  expect?: string;
  cleanup?: string;
  /** Part of the short run through the MCP connector, which really runs tools. */
  connector?: boolean;
};

type Schema = {
  type?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  pattern?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
};
export type Tool = {
  name: string;
  description?: string;
  inputSchema: Schema;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
};

/** What is wrong with a value against the parts of JSON Schema the cases use. */
function valueProblems(where: string, value: unknown, schema: Schema): string[] {
  if (schema.enum && !schema.enum.includes(value)) return [`${where}: ${JSON.stringify(value)} is not in the enum`];
  if (schema.type === "string") {
    if (typeof value !== "string") return [`${where}: not a string`];
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return [`${where}: does not match the pattern`];
  }
  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number") return [`${where}: not a number`];
    if (schema.type === "integer" && !Number.isInteger(value)) return [`${where}: not a whole number`];
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) return [`${where}: out of range`];
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${where}: not a list`];
    return value.flatMap((item, i) => valueProblems(`${where}[${i}]`, item, schema.items ?? {}));
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null) return [`${where}: not an object`];
    return Object.entries(value).flatMap(([key, v]) => {
      const property = schema.properties?.[key];
      return property ? valueProblems(`${where}.${key}`, v, property) : [`${where}.${key}: the tool has no such argument`];
    });
  }
  return [];
}

/** Everything wrong with the cases against the server's real tools and the seed SQL. Empty when nothing is. */
export function checkCases(cases: Case[], tools: Tool[], seedSql: string): string[] {
  const found: string[] = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  if (cases.length !== 30) found.push(`expected 30 cases, found ${cases.length}`);
  if (new Set(cases.map((c) => c.id)).size !== cases.length) found.push("IDs are not unique");
  const firstWrite = cases.findIndex((c) => c.access === "write");
  if (firstWrite >= 0 && cases.slice(firstWrite).some((c) => c.access !== "write")) found.push("write cases must come last");

  for (const c of cases) {
    const bad = (text: string) => found.push(`${c.id}: ${text}`);
    if (tools.some((t) => c.prompt.includes(t.name))) bad("the prompt names a tool");
    if (c.access === "write" && !c.cleanup) bad("a write case needs a cleanup step");
    if (c.connector && c.access === "write") bad("a write case can't run through the connector");

    for (const choice of [...(c.tool ? [{ tool: c.tool, args: c.args }] : []), ...c.also]) {
      const tool = byName.get(choice.tool);
      if (!tool) {
        bad(`no tool called ${choice.tool}`);
        continue;
      }
      for (const problem of valueProblems(choice.tool, choice.args, tool.inputSchema)) bad(problem);
      const access = tool.annotations?.readOnlyHint ? "read" : "write";
      if (access !== c.access) bad(`${choice.tool} is a ${access} tool, the case says ${c.access}`);
    }

    const widget = (c.tool && byName.get(c.tool)?._meta?.ui?.resourceUri) || null;
    if (widget !== c.widget) bad(`widget should be ${widget}`);

    // Named customers and products must be in the demo data.
    const items = (c.args.items as { product: string }[] | undefined) ?? [];
    for (const name of [c.args.customer, c.args.product, ...items.map((i) => i.product)]) {
      if (typeof name === "string" && !seedSql.toLowerCase().includes(name.toLowerCase())) bad(`"${name}" is not in the seed data`);
    }
  }
  return found;
}

/** True when every expected key argument is in the call. Text matches if the call's value contains it, ignoring case. */
export function argsMatch(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string") return typeof actual === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e) => actual.some((a) => argsMatch(e, a)));
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null) return false;
    return Object.entries(expected).every(([key, value]) => argsMatch(value, (actual as Record<string, unknown>)[key]));
  }
  return expected === actual;
}

/** Scores the first call the model made (undefined: it made none) against one case. */
export function scoreCall(c: Case, call: Choice | undefined): { toolRight: boolean; argsRight: boolean } {
  if (!call) return { toolRight: c.tool === null, argsRight: c.tool === null };
  const choices = [...(c.tool ? [{ tool: c.tool, args: c.args }] : []), ...c.also].filter((x) => x.tool === call.tool);
  return { toolRight: choices.length > 0, argsRight: choices.some((x) => argsMatch(x.args, call.args)) };
}
