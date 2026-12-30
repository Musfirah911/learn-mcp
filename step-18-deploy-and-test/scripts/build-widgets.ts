// Builds each widget into one self-contained HTML file in widgets/dist/.
// The Worker imports those files as strings and serves them as ui:// resources.
import { renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = new URL("../widgets/", import.meta.url);
const widgets = ["orders-table", "sales-chart", "order-form", "task-status"];

rmSync(new URL("dist/", root), { recursive: true, force: true });

for (const name of widgets) {
  process.env.WIDGET = name;
  await build({ configFile: fileURLToPath(new URL("vite.config.ts", root)), logLevel: "warn" });
  // Vite writes dist/<name>/index.html; flatten it to dist/<name>.html.
  renameSync(new URL(`dist/${name}/index.html`, root), new URL(`dist/${name}.html`, root));
  rmSync(new URL(`dist/${name}/`, root), { recursive: true, force: true });
  console.log(`built widgets/dist/${name}.html`);
}
