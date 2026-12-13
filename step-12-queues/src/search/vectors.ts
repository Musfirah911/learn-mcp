// Shared by the Worker and the Node scripts, so it imports nothing from Cloudflare.

/** bge-m3 returns 1,024 numbers per text; the database column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/** Stored in each row's embedding_model, so vectors from two models never mix. */
export const BGE_M3_MODEL = "bge-m3";
export const TEST_MODEL = "test-hash-v1";

/**
 * Fails loudly unless there is one vector per input text and every vector is
 * exactly 1,024 finite numbers. A wrong shape stored quietly would give search
 * results that look fine and are wrong, so nothing is padded, cut or guessed.
 */
export function checkVectors(raw: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(raw)) {
    throw new Error("Embedding failed: the model did not return a list of vectors.");
  }
  if (raw.length !== expectedCount) {
    throw new Error(`Embedding failed: sent ${expectedCount} texts and got ${raw.length} vectors back.`);
  }
  raw.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(vector) ? vector.length : typeof vector;
      throw new Error(`Embedding failed: vector ${index} has ${got} numbers, expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${index} contains something that is not a number.`);
    }
  });
  return raw as number[][];
}

/** pgvector's text form: '[0.1,0.2,...]', passed as a parameter and cast with ::vector. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
