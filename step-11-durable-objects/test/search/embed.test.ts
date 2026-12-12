import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { embed, modelName } from "../../src/search/embed.ts";
import { testEmbed } from "../../src/search/test-embedder.ts";
import { EMBEDDING_DIMENSIONS, TEST_MODEL, checkVectors } from "../../src/search/vectors.ts";

const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe("embed with the test embedder", () => {
  it("is selected by the EMBEDDINGS variable and returns 1,024 numbers per text", async () => {
    const result = await embed(env as never, ["discounts above ten percent", "returns within thirty days"]);
    expect(modelName(env as never)).toBe(TEST_MODEL);
    expect(result.model).toBe(TEST_MODEL);
    expect(result.vectors).toHaveLength(2);
    for (const v of result.vectors) expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("is deterministic and ranks shared words closer", () => {
    expect(testEmbed("discount limit")).toEqual(testEmbed("discount limit"));
    const q = testEmbed("what discount limit applies");
    expect(cosine(q, testEmbed("discount limit is ten percent"))).toBeGreaterThan(cosine(q, testEmbed("returns within thirty days")));
  });

  it("never touches the AI binding", async () => {
    const trap = { ...env, AI: { run: () => { throw new Error("AI must not be called in tests"); } } };
    await expect(embed(trap as never, ["hello"])).resolves.toBeTruthy();
  });
});

describe("checkVectors fails loudly", () => {
  const good = () => new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1);
  it("accepts exactly 1,024 numbers per text", () => {
    expect(checkVectors([good()], 1)).toHaveLength(1);
  });
  it("rejects a wrong dimension, a wrong count and non-numbers", () => {
    expect(() => checkVectors([good().slice(1)], 1)).toThrow(/1023 numbers, expected 1024/);
    expect(() => checkVectors([good()], 2)).toThrow(/sent 2 texts and got 1/);
    expect(() => checkVectors([[...good().slice(1), Number.NaN]], 1)).toThrow(/not a number/);
    expect(() => checkVectors(undefined, 1)).toThrow(/did not return a list/);
  });
  it("makes embed() throw when the real model returns a wrong shape", async () => {
    const bad = { AI: { run: async () => ({ data: [[1, 2, 3]] }) } };
    await expect(embed(bad as never, ["x"])).rejects.toThrow(/expected 1024/);
  });
});
