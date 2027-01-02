import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
const candidates = (base) => {
  const stem = base.replace(/\.(js|mjs)$/, "");
  return [
    base,
    stem + ".ts",
    stem + ".tsx",
    stem + ".mts",
    stem + ".d.ts",
    base + ".ts",
    base + ".tsx",
    base + ".mts",
    base + ".d.ts",
    base + ".js",
    base + ".mjs",
    join(base, "index.ts"),
    join(base, "index.d.ts"),
    join(base, "index.js"),
  ];
};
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
  const allTypeOnly = (elements) =>
    elements.length > 0 && elements.every((element) => element.isTypeOnly);
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = ts.isImportDeclaration(node)
        ? node.importClause
        : undefined;
      const bindings = clause?.namedBindings;
      const exportClause = ts.isExportDeclaration(node)
        ? node.exportClause
        : undefined;
      const typeOnly = Boolean(
        clause?.isTypeOnly ||
        node.isTypeOnly ||
        (bindings &&
          ts.isNamedImports(bindings) &&
          !clause.name &&
          allTypeOnly(bindings.elements)) ||
        (exportClause &&
          ts.isNamedExports(exportClause) &&
          allTypeOnly(exportClause.elements)),
      );
      specs.push({ spec: node.moduleSpecifier.text, typeOnly });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      specs.push({ spec: node.argument.literal.text, typeOnly: true });
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length &&
      ts.isStringLiteral(node.arguments[0])
    )
      specs.push({ spec: node.arguments[0].text, typeOnly: false });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
};
const graph = new Map();
for (const file of files) {
  if (file.startsWith("docs/") || file.includes("/docs/"))
    errors.push(
      `NEW VIOLATION ${file}: docs folder is forbidden by repo AGENTS.md policy, no docs folder at any level`,
    );
  if (file.endsWith("SKILL.md") && !file.startsWith("plugins-fixture/"))
    errors.push(`NEW VIOLATION ${file}: skills live only in akho-plugins`);
  if (!/\.(ts|tsx|mts|js|mjs)$/.test(file)) continue;
  if (file.startsWith("vendor/")) continue;
  const edges = [];
  for (const { spec, typeOnly } of specifiersOf(file)) {
    const target = resolveSpecifier(file, spec);
    if (target && !typeOnly) edges.push(target);
    if (!isArch(file)) continue;
    if (!target && spec.startsWith("."))
      errors.push(
        `NEW VIOLATION import path ${file} -> ${spec} -> unresolved: relative import does not resolve to a tracked file`,
      );
    const targetPath = target ?? spec;
    if (legacy.some((dir) => targetPath.includes(dir)))
      errors.push(
        `NEW VIOLATION import path ${file} -> ${spec} -> ${targetPath}: architecture module imports legacy area`,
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
        `NEW VIOLATION import path ${file} -> ${spec} -> ${targetPath}: forbidden dependency direction ${from} to ${to}`,
      );
    if (from !== "bootstrap" && targetPath.startsWith("host/"))
      errors.push(
        `NEW VIOLATION import path ${file} -> ${spec} -> ${targetPath}: ${from} must not import host implementation`,
      );
  }
  graph.set(file, edges);
}
const cycleGroups = (nodes) => {
  let index = 0;
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const groups = [];
  const strongConnect = (node) => {
    indices.set(node, index);
    low.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!nodes.has(next)) continue;
      if (!indices.has(next)) {
        strongConnect(next);
        low.set(node, Math.min(low.get(node), low.get(next)));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), indices.get(next)));
      }
    }
    if (low.get(node) === indices.get(node)) {
      const group = [];
      for (;;) {
        const member = stack.pop();
        onStack.delete(member);
        group.push(member);
        if (member === node) break;
      }
      if (group.length > 1 || (graph.get(node) ?? []).includes(node))
        groups.push(group.sort());
    }
  };
  for (const node of nodes) if (!indices.has(node)) strongConnect(node);
  return groups;
};
const allCycleGroups = cycleGroups(new Set(graph.keys())).sort((a, b) =>
  a.join("\n").localeCompare(b.join("\n")),
);
const baselineCycles = allCycleGroups.filter(
  (group) => !group.some((file) => isArch(file)),
);
for (const group of allCycleGroups) {
  if (!group.some((file) => isArch(file))) continue;
  const kind = group.every((file) => isArch(file))
    ? "architecture cycle"
    : "cross-boundary cycle";
  errors.push(
    `NEW VIOLATION ${kind} (${group.length} files): ${group.join(" -> ")} (architecture cycles always fail, baseline cannot accept them)`,
  );
}
const legacyImporters = [...graph.entries()]
  .filter(([file, edges]) => !legacy.some((dir) => file.startsWith(dir)) && edges.some((e) => legacy.some((dir) => e.startsWith(dir))))
  .map(([file]) => file)
  .sort();
const baselinePath = "scripts/architecture-baseline.json";
if (process.env.ARCH_CHECK_WRITE_BASELINE === "1") {
  writeFileSync(
    baselinePath,
    JSON.stringify({ legacyCycleGroups: baselineCycles, legacyImporters }, null, 2) + "\n",
  );
  console.log(`architecture baseline written: ${baselineCycles.length} groups, ${legacyImporters.length} legacy importers`);
}
let trackedBaseline = [];
try {
  trackedBaseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ).legacyCycleGroups;
} catch {}
const groupKey = (group) => [...group].sort().join("\n");
const trackedKeys = new Set((trackedBaseline ?? []).map(groupKey));
for (const group of baselineCycles)
  if (!trackedKeys.has(groupKey(group)))
    errors.push(
      `NEW VIOLATION untracked cycle group (${group.length} files): ${group.join(" -> ")} (run ARCH_CHECK_WRITE_BASELINE=1 npm run check:architecture to track deliberately)`,
    );
const currentKeys = new Set(baselineCycles.map(groupKey));
for (const group of trackedBaseline ?? [])
  if (!currentKeys.has(groupKey(group)))
    errors.push(
      `STALE BASELINE cycle group no longer present (${group.length} files): ${group.join(" -> ")} (run ARCH_CHECK_WRITE_BASELINE=1 npm run check:architecture to update)`,
    );
if (process.env.ARCH_CHECK_VERBOSE === "1")
  for (const cycle of baselineCycles)
    console.log(
      `BASELINE EXCEPTION tracked cycle group (${cycle.length} files): ${cycle.join(" -> ")}`,
    );
let trackedImporters = null;
try { trackedImporters = JSON.parse(readFileSync(baselinePath, "utf8")).legacyImporters; } catch {}
if (Array.isArray(trackedImporters)) {
  const trackedSet = new Set(trackedImporters);
  for (const file of legacyImporters)
    if (!trackedSet.has(file))
      errors.push(`NEW VIOLATION legacy importer ${file}: imports quarantined Continue area, baseline is shrinking-only`);
  const currentSet = new Set(legacyImporters);
  for (const file of trackedImporters)
    if (!currentSet.has(file))
      errors.push(`STALE BASELINE legacy importer no longer present ${file}: run ARCH_CHECK_WRITE_BASELINE=1 npm run check:architecture to ratchet down`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(
  `architecture check PASS (${files.length} tracked files, ${baselineCycles.length} tracked baseline cycle groups, ${legacyImporters.length} legacy importers ratcheted)`,
);
