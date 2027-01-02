import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import ts from "typescript";

const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const tracked = new Set(files);
const errors = [];
const legacy = [
  "autocomplete/",
  "nextEdit/",
  "continueServer/",
  "promptFiles/",
];
const archDirs = [
  "server/bootstrap/",
  "server/transport/",
  "modules/",
  "runtime/",
  "infrastructure/",
  "shared/",
];
const isArch = (file) => archDirs.some((dir) => file.startsWith(dir));
const layer = (file) => {
  if (file.startsWith("server/transport/")) return "transport";
  if (file.startsWith("server/bootstrap/")) return "bootstrap";
  if (file.startsWith("modules/")) return "modules";
  if (file.startsWith("runtime/")) return "runtime";
  if (file.startsWith("infrastructure/")) return "infrastructure";
  if (file.startsWith("shared/")) return "shared";
  return "legacy";
};
const forbidden = {
  transport: ["legacy-core", "modules", "runtime", "infrastructure"],
  modules: ["transport", "bootstrap"],
  runtime: ["transport", "bootstrap", "modules"],
  infrastructure: ["transport", "bootstrap", "modules", "runtime"],
  bootstrap: [],
  shared: ["transport", "bootstrap", "modules", "runtime", "infrastructure"],
};
const paths = (() => {
  try {
    const cfg = JSON.parse(readFileSync("tsconfig.base.json", "utf8"));
    return cfg.compilerOptions?.paths ?? {};
  } catch {
    return {};
  }
})();
const candidates = (base) => [
  base,
  base + ".ts",
  base + ".tsx",
  base + ".mts",
  base + ".js",
  base + ".mjs",
  join(base, "index.ts"),
  join(base, "index.tsx"),
  join(base, "index.js"),
];
const resolveSpecifier = (file, spec) => {
  let bases = [];
  if (spec.startsWith(".")) bases = [normalize(join(dirname(file), spec))];
  else {
    for (const [pattern, targets] of Object.entries(paths)) {
      const star = pattern.indexOf("*");
      const prefix = star === -1 ? pattern : pattern.slice(0, star);
      if (!spec.startsWith(prefix)) continue;
      const rest = spec.slice(prefix.length);
      for (const target of targets)
        bases.push(normalize(target.replace("*", rest)));
    }
  }
  for (const base of bases)
    for (const cand of candidates(base)) {
      const clean = cand.split("\\").join("/");
      if (tracked.has(clean)) return clean;
      if (existsSync(clean) && /\.(ts|tsx|mts|js|mjs)$/.test(clean))
        return clean;
    }
  return null;
};
const specifiersOf = (file) => {
  const text = readFileSync(file, "utf8");
  const kind = file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : file.endsWith(".js") || file.endsWith(".mjs")
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const specs = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specs.push(node.moduleSpecifier.text);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length &&
      ts.isStringLiteral(node.arguments[0])
    )
      specs.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
};
const graph = new Map();
for (const file of files) {
  if (file.startsWith("docs/") || file.includes("/docs/"))
    errors.push(
      `${file}: docs folder is forbidden by repo AGENTS.md policy, no docs folder at any level`,
    );
  if (file.endsWith("SKILL.md") && !file.startsWith("plugins-fixture/"))
    errors.push(`${file}: skills live only in akho-plugins`);
  if (!/\.(ts|tsx|mts|js|mjs)$/.test(file)) continue;
  if (file.startsWith("vendor/")) continue;
  const edges = [];
  for (const spec of specifiersOf(file)) {
    const target = resolveSpecifier(file, spec);
    if (target) edges.push(target);
    if (!isArch(file)) continue;
    const targetPath = target ?? spec;
    if (legacy.some((dir) => targetPath.includes(dir)))
      errors.push(
        `${file} -> ${spec} -> ${targetPath}: architecture module imports legacy area`,
      );
    const from = layer(file);
    const to =
      targetPath === "core.ts" ||
      targetPath.startsWith("tools/callTool") ||
      targetPath.startsWith("subagents/orchestrator")
        ? "legacy-core"
        : target
          ? layer(target)
          : null;
    if (to && forbidden[from]?.includes(to))
      errors.push(
        `${file} -> ${spec} -> ${targetPath}: forbidden dependency direction ${from} to ${to}`,
      );
    if (from === "runtime" && targetPath.startsWith("host/"))
      errors.push(
        `${file} -> ${spec} -> ${targetPath}: runtime must not import host implementation`,
      );
    if (from === "modules" && targetPath.startsWith("host/"))
      errors.push(
        `${file} -> ${spec} -> ${targetPath}: modules must not import host implementation`,
      );
  }
  graph.set(file, edges);
}
const findCycles = (nodes) => {
  const cycles = [];
  const state = new Map();
  const visit = (node, path) => {
    state.set(node, 1);
    for (const next of graph.get(node) ?? []) {
      if (!nodes.has(next)) continue;
      if (state.get(next) === 1) cycles.push([...path, node, next]);
      else if (!state.has(next)) visit(next, [...path, node]);
    }
    state.set(node, 2);
  };
  for (const node of nodes) if (!state.has(node)) visit(node, []);
  return cycles;
};
const archNodes = new Set([...graph.keys()].filter(isArch));
const legacyNodes = new Set([...graph.keys()].filter((f) => !isArch(f)));
for (const cycle of findCycles(archNodes))
  errors.push(`new architecture cycle: ${cycle.join(" -> ")}`);
const baselineCycles = findCycles(legacyNodes);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(
  `architecture check PASS (${files.length} tracked files, ${baselineCycles.length} legacy baseline cycle groups reported, 0 new architecture cycles)`,
);
