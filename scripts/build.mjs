import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(root, "dist");
const uiOutDir = resolve(distDir, "ui");

mkdirSync(uiOutDir, { recursive: true });

console.log("[1/3] Compiling TypeScript server...");
execFileSync(resolve(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});

// Make dist/server.js executable
try {
  chmodSync(resolve(distDir, "server/index.js"), 0o755);
} catch {
  // ignore if missing
}

console.log("[2/3] Bundling interactive MCP App UI...");
const uiResult = await build({
  entryPoints: [resolve(root, "src/ui/main.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
  logLevel: "info",
});

const jsBundle = uiResult.outputFiles[0].text;
const cssContent = readFileSync(resolve(root, "src/ui/styles.css"), "utf8");
const template = readFileSync(resolve(root, "src/ui/index.html"), "utf8");

// Inline safely so closing </script> inside JS cannot break the HTML tag.
const safeJs = jsBundle.replace(/<\/script/gi, "<\\/script");
const safeCss = cssContent.replace(/<\/style/gi, "<\\/style");

const singleHtml = template
  .replace("/*__INLINE_CSS__*/", () => safeCss)
  .replace("/*__INLINE_JS__*/", () => safeJs);

const outHtmlPath = resolve(uiOutDir, "app.html");
writeFileSync(outHtmlPath, singleHtml, "utf8");

const kb = (Buffer.byteLength(singleHtml, "utf8") / 1024).toFixed(1);
console.log(`[3/3] Built single-file UI: dist/ui/app.html (${kb} KiB)`);
