// Splits a short markdown policy into one passage per numbered rule.
// Pure: no Cloudflare or Node imports, so the Worker and the scripts share it.
//
// One rule per passage means a match, a citation and an answer are about the
// same thing. `line` is the rule's real line number in the file (the title,
// owner line and blank lines count), so "discounts, line 5" can be checked.

export const MAX_POLICY_BYTES = 20_000;
export const MAX_RULES = 100;

export type Passage = { line: number; content: string };
export type SplitPolicy = { documentId: string; title: string; passages: Passage[] };

export class PolicyError extends Error {}

/** A document's name: shared with the tool's input schema, so both refuse the same names. */
export const DOCUMENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function splitPolicy(documentId: string, text: string): SplitPolicy {
  if (!DOCUMENT_NAME.test(documentId)) {
    throw new PolicyError(`"${documentId}" is not a valid document name: use lower-case letters, digits and hyphens.`);
  }
  if (new TextEncoder().encode(text).length > MAX_POLICY_BYTES) {
    throw new PolicyError(`${documentId} is too large (over ${MAX_POLICY_BYTES} bytes). Split it into smaller documents.`);
  }

  const lines = text.split(/\r?\n/);
  let title = documentId;
  const passages: Passage[] = [];

  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    const heading = /^#\s+(.+)$/.exec(raw);
    if (heading && lineNo <= 3 && title === documentId) {
      title = heading[1]!.trim();
      return;
    }
    const rule = /^\s*\d+\.(?:\s+(.*))?$/.exec(raw);
    if (!rule) return;
    const content = (rule[1] ?? "").trim();
    if (content === "") throw new PolicyError(`${documentId}, line ${lineNo}: the rule is empty.`);
    passages.push({ line: lineNo, content });
  });

  if (passages.length === 0) {
    throw new PolicyError(`${documentId} has no numbered rules. Write each rule on its own line, like "1. Discounts above 10% need approval."`);
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyError(`${documentId} has ${passages.length} rules; the limit is ${MAX_RULES}.`);
  }
  return { documentId, title, passages };
}
