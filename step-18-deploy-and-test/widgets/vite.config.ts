import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE widget per run (the name comes from WIDGET), because singlefile inlines
// everything into a single HTML file and needs a single entry. scripts/build-widgets.ts
// loops over the widgets. This config never loads the Cloudflare plugin.
const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to a folder name, or run `npm run build:widgets`.");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "dist",
    emptyOutDir: false, // the build script empties dist once, so widgets don't erase each other
    rollupOptions: { input: `${widget}/index.html` },
  },
});
