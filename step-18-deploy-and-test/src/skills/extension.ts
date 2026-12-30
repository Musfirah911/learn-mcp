import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { skillSource } from "./source";

/**
 * Module-level, like the server's other fixed config: it holds no request data.
 * The cache hint is ours to choose. "private" tells shared caches not to hand
 * one company's answer to another; it is a hint, not protection.
 */
export const skillsExtension = new SkillsExtension({
  source: skillSource,
  cacheHint: { cacheScope: "private", ttlMs: 60_000 },
});
