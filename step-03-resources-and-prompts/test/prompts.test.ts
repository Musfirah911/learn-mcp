import { describe, expect, it } from "vitest";
import { rpc, rpcReply } from "./helpers";

type ListedPrompt = {
  name: string;
  title?: string;
  arguments?: { name: string; required?: boolean }[];
};
type GetPromptResult = {
  description?: string;
  messages: { role: string; content: { type: string; text: string } }[];
};

const getPrompt = (args: Record<string, string>) =>
  rpcReply<GetPromptResult>("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");

describe("summarize_notes prompt", () => {
  it("is listed with a title and one optional tag argument", async () => {
    const { prompts } = await rpc<{ prompts: ListedPrompt[] }>("prompts/list", {});
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]?.title).toBeTruthy();
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("without a tag, tells the model to use the notes tools and resources for all notes", async () => {
    const { result, error } = await getPrompt({});
    expect(error).toBeUndefined();
    expect(result?.messages).toHaveLength(1);
    const message = result?.messages[0];
    expect(message?.role).toBe("user");
    const text = message?.content.text ?? "";
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("with no category");
  });

  it("with a tag, filters list_notes by that category", async () => {
    const { result } = await getPrompt({ tag: "order" });
    const text = result?.messages[0]?.content.text ?? "";
    expect(text).toContain('category: "order"');
    expect(result?.description).toContain("order");
  });

  it("refuses a tag that isn't a category", async () => {
    const { result, error } = await getPrompt({ tag: "bananas" });
    expect(result).toBeUndefined();
    expect(error?.code).toBe(-32602);
  });

  it("autocompletes the tag from the categories", async () => {
    const result = await rpc<{ completion: { values: string[] } }>("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "su" },
    });
    expect(result.completion.values).toEqual(["supplier"]);
  });
});
