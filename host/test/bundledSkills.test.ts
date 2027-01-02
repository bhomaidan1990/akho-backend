import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { installBundledSkills } from "../main/bundledSkills.ts";

function tempSkills(names: string[]): string {
  const source = join(mkdtempSync(join(tmpdir(), "bundled-source-")), "skills");
  for (const name of names) {
    mkdirSync(join(source, name), { recursive: true });
    writeFileSync(
      join(source, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Temporary test skill.\nmetadata:\n  preload: "true"\n---\n\nBody.\n`,
    );
  }
  return source;
}

test("installs every bundled skill into an empty skills folder", () => {
  const source = tempSkills(["alpha-skill", "beta-skill"]);
  const target = join(mkdtempSync(join(tmpdir(), "bundled-skills-")), "skills");
  installBundledSkills(source, target);
  assert.deepEqual(readdirSync(target).sort(), ["alpha-skill", "beta-skill"]);
  for (const name of readdirSync(source)) {
    assert.match(
      readFileSync(join(target, name, "SKILL.md"), "utf8"),
      new RegExp(`^---\\nname: ${name}\\n`),
    );
  }
});

test("never overwrites a skill the user already has", () => {
  const source = tempSkills(["alpha-skill"]);
  const target = mkdtempSync(join(tmpdir(), "bundled-skills-"));
  mkdirSync(join(target, "alpha-skill"));
  writeFileSync(join(target, "alpha-skill", "SKILL.md"), "user edit");
  installBundledSkills(source, target);
  assert.equal(
    readFileSync(join(target, "alpha-skill", "SKILL.md"), "utf8"),
    "user edit",
  );
  assert.deepEqual(readdirSync(target).sort(), ["alpha-skill"]);
});

test("backend carries no fixture or shipped skills, akho-plugins owns skills", () => {
  const root = join(import.meta.dirname, "..", "..");
  assert.equal(existsSync(join(root, "plugins-fixture")), false);
  const skip = new Set([
    ".git",
    "node_modules",
    "out",
    ".ci",
    "coverage",
    ".integration",
  ]);
  const found: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), childRel);
      else if (entry.name === "SKILL.md") found.push(childRel);
    }
  };
  walk(root, "");
  assert.deepEqual(found, []);
});
