import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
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
];
for (const file of files) {
  if (file.startsWith("docs/") || file.includes("/docs/"))
    errors.push(`${file}: docs folder is forbidden`);
  if (file.endsWith("SKILL.md") && !file.startsWith("plugins-fixture/"))
    errors.push(`${file}: skills live only in akho-plugins`);
  if (!archDirs.some((dir) => file.startsWith(dir))) continue;
  if (!/\.(ts|tsx|mts|mjs)$/.test(file)) continue;
  const text = readFileSync(file, "utf8");
  for (const spec of text.matchAll(
    /(?:from|import)\s*\(?\s*["']([^"']+)["']/g,
  )) {
    const target = spec[1];
    if (legacy.some((dir) => target.includes(dir)))
      errors.push(`${file}: architecture module imports legacy ${target}`);
    if (
      file.startsWith("server/transport/") &&
      /(^|\/)(core|tools\/callTool|subagents\/orchestrator)(\.|$)/.test(target)
    )
      errors.push(
        `${file}: transport must delegate through services, not ${target}`,
      );
  }
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`architecture check PASS (${files.length} tracked files)`);
