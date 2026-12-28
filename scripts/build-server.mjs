import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

import { assertInstalledVersion } from "./installedVersion.mjs";

const repoDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(repoDir, "out");
const deps = JSON.parse(
  readFileSync(join(repoDir, "package.json"), "utf8"),
).dependencies;
for (const name of [
  "web-tree-sitter",
  "tree-sitter-wasms",
  "pdfjs-dist",
  "jsdom",
]) {
  const requireFrom = createRequire(join(repoDir, "package.json"));
  let resolved;
  for (const specifier of [name, `${name}/package.json`]) {
    try {
      resolved = requireFrom.resolve(specifier);
      break;
    } catch {}
  }
  if (!resolved)
    throw new Error(`${name} is not installed; run npm ci and rebuild`);
  let dir = dirname(resolved);
  let installed;
  for (let depth = 0; depth < 6 && !installed; depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === name) installed = pkg.version;
    } catch {}
    dir = dirname(dir);
  }
  assertInstalledVersion(name, installed ?? "missing", deps[name]);
}

mkdirSync(outDir, { recursive: true });
const external = [
  "@vscode/sqlite3",
  "@vscode/ripgrep",
  "@lancedb/lancedb",
  "@napi-rs/canvas",
  "onnxruntime-node",
  "node-pty",
  "@parcel/watcher",
  "esbuild",
  "puppeteer",
  "puppeteer-chromium-resolver",
  "./xhr-sync-worker.js",
];
for (const [entry, outfile] of [
  ["host/engine/index.ts", "engine.cjs"],
  ["server/main.ts", "server.cjs"],
]) {
  await esbuild.build({
    entryPoints: [join(repoDir, entry)],
    outfile: join(outDir, outfile),
    bundle: true,
    external,
    format: "cjs",
    platform: "node",
    target: "node24",
    sourcemap: true,
    inject: [join(repoDir, "scripts", "importMetaUrl.js")],
    define: { "import.meta.url": "importMetaUrl" },
    logLevel: "warning",
  });
}
await esbuild.build({
  entryPoints: [
    join(repoDir, "llm", "llamaTokenizerWorkerPool.mjs"),
    join(repoDir, "llm", "tiktokenWorkerPool.mjs"),
  ],
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  logLevel: "warning",
});
const requireFrom = createRequire(join(repoDir, "package.json"));
cpSync(
  join(dirname(requireFrom.resolve("web-tree-sitter")), "tree-sitter.wasm"),
  join(outDir, "tree-sitter.wasm"),
);
cpSync(
  join(
    repoDir,
    "node_modules",
    "jsdom",
    "lib",
    "jsdom",
    "living",
    "xhr",
    "xhr-sync-worker.js",
  ),
  join(outDir, "xhr-sync-worker.js"),
);
cpSync(
  join(dirname(requireFrom.resolve("tree-sitter-wasms/package.json")), "out"),
  join(outDir, "tree-sitter-wasms"),
  { recursive: true, dereference: true },
);
const pdfjsDir = dirname(requireFrom.resolve("pdfjs-dist/package.json"));
for (const assets of ["cmaps", "standard_fonts", "wasm"]) {
  cpSync(join(pdfjsDir, assets), join(outDir, "pdfjs", assets), {
    recursive: true,
  });
}
rmSync(join(outDir, "models"), { recursive: true, force: true });
cpSync(join(repoDir, "models"), join(outDir, "models"), { recursive: true });
cpSync(join(repoDir, "skills"), join(outDir, "skills"), { recursive: true });
for (const worker of [
  "llamaTokenizerWorkerPool.mjs",
  "tiktokenWorkerPool.mjs",
]) {
  const text = readFileSync(join(outDir, worker), "utf8");
  if (/from\s*["']workerpool["']|require\(["']workerpool["']\)/.test(text)) {
    throw new Error(`${worker} still imports bare "workerpool"`);
  }
}
console.log("built out/server.cjs and out/engine.cjs");
