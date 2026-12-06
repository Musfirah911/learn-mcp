import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name such as \"Asia/Karachi\", \"Europe/London\" or \"America/New_York\". Leave it out for UTC. Convert a city or country the user names into its IANA zone.",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone the time is given in."),
  local: z.string().describe("The date and time in that zone, written for people."),
  iso: z.string().describe("The same moment as an ISO 8601 timestamp in UTC."),
});

/** Returns the canonical zone name, or null if the runtime doesn't know it. */
function resolveTimezone(timezone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    // Intl throws a RangeError for an unknown zone.
    return null;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, in UTC or in a given IANA time zone. Use it whenever the user asks what time or date it is, anywhere in the world.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true, // changes nothing
        idempotentHint: false, // the answer changes every second
        openWorldHint: false, // reads the server's clock, no outside system
      },
    },
    async ({ timezone = "UTC" }) => {
      const zone = resolveTimezone(timezone);

      // A clear, recoverable error: the model can fix the zone name and try again.
      if (zone === null) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${timezone}". Use an IANA name such as "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: zone, local, iso: now.toISOString() };

      return {
        content: [{ type: "text", text: `It is ${local} (${zone}).` }],
        structuredContent: output,
      };
    },
  );
}
