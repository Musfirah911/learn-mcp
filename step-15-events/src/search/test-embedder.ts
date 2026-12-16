import { EMBEDDING_DIMENSIONS } from "./vectors.ts";

// A deterministic stand-in for bge-m3: each word is hashed into one of 1,024
// slots, and the vector is scaled to length 1. The same text always gives the
// same vector, and texts that share words point the same way. It needs no
// network and no Cloudflare login, so unit tests and CI can run anywhere.
// It tests the wiring (shapes, storage, scoping), NOT the quality of real
// meaning-based search: it only matches shared words, not synonyms.

const STOP_WORDS = new Set(["a", "an", "the", "of", "to", "is", "are", "for", "and", "or", "in", "on", "we", "our", "do", "does", "can", "i"]);

function hashWord(word: string): number {
  let h = 2166136261; // FNV-1a
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;
    const slot = hashWord(word) % EMBEDDING_DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  // Text with no usable words still gets a valid, non-zero vector.
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}
