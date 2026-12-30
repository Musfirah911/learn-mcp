import { BGE_M3_MODEL, TEST_MODEL, checkVectors } from "./vectors.ts";
import { testEmbed } from "./test-embedder.ts";

// Turns texts into vectors with Workers AI (the AI binding in cloudflare.config.ts).
// No database access here: callers embed first, then open a transaction.
//
// The question and the passages MUST be embedded by the same model. Each model
// builds its own "map" of meaning, so numbers from two models are like
// coordinates on two different maps: the distance between them means nothing.
// That is why every stored vector records its model and search filters on it.

export type EmbedEnv = {
  AI: Ai;
  /** "test" selects the deterministic test embedder. Set only in the test config. */
  EMBEDDINGS?: string;
};

export type Embedded = { vectors: number[][]; model: string };

const MODEL_ID = "@cf/baai/bge-m3";
// The model accepts at most 100 texts per call.
const BATCH_SIZE = 100;

export async function embed(env: EmbedEnv, texts: string[]): Promise<Embedded> {
  if (texts.length === 0) return { vectors: [], model: modelName(env) };

  if (env.EMBEDDINGS === "test") {
    return { vectors: checkVectors(texts.map(testEmbed), texts.length), model: TEST_MODEL };
  }

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const result = (await env.AI.run(MODEL_ID, { text: batch })) as { data?: unknown };
    vectors.push(...checkVectors(result?.data, batch.length));
  }
  return { vectors, model: BGE_M3_MODEL };
}

/** Which model embed() would use, for filtering search to matching vectors. */
export function modelName(env: Pick<EmbedEnv, "EMBEDDINGS">): string {
  return env.EMBEDDINGS === "test" ? TEST_MODEL : BGE_M3_MODEL;
}
