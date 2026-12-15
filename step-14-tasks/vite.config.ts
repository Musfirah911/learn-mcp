import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // Some packages import Zod as "zod" and others as "zod/v4", which would bundle
    // Zod twice ("ZodLazy is not a constructor" at startup). Both names are the same
    // Zod 4 API, so point "zod/v4" at "zod" to keep one copy.
    alias: { "zod/v4": "zod" },
  },
});
