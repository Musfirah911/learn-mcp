import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useState } from "react";

// One hook for every widget: connects to the host, applies its theme and CSS variables,
// and resizes the iframe to fit. Handlers go in onAppCreated so they exist before connect().
export function useStockroomApp(setup: (app: App) => void) {
  const [hostContext, setHostContext] = useState<McpUiHostContext | null>(null);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "stockroom-widget", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.onhostcontextchanged = (ctx) => setHostContext((prev) => ({ ...prev, ...ctx }));
      setup(created);
    },
  });
  useHostStyles(app, hostContext);
  return { app, isConnected, error, hostContext };
}
