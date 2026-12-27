import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(root, "dist/worker");
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [resolve(root, "src/worker/index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: ["es2022"],
  outfile: resolve(outDir, "worker.js"),
  minify: true,
  loader: {
    ".html": "text",
  },
  logLevel: "info",
});

console.log("[worker] Built dist/worker/worker.js");
