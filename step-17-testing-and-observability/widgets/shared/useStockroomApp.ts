import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useEffect, useState } from "react";
import { logFailure } from "./errors.ts";

// One hook for every widget: connects to the host, applies its theme and CSS variables,
// and resizes the iframe to fit. Handlers go in onAppCreated so they exist before connect().
export function useStockroomApp(setup: (app: App) => void) {
  const [changed, setChanged] = useState<McpUiHostContext | null>(null);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "stockroom-widget", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.onhostcontextchanged = (ctx) => setChanged((prev) => ({ ...prev, ...ctx }));
      setup(created);
    },
  });
  // The host's first context comes with the connection; later changes arrive as updates.
  const hostContext: McpUiHostContext | null = changed ?? (isConnected ? (app?.getHostContext() ?? null) : null);
  useHostStyles(app, hostContext);
  useEffect(() => {
    if (error) logFailure("connect", error);
  }, [error]);
  return { app, isConnected, error, hostContext };
}
