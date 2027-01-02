import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { validatePluginPins } from "./check-plugin-pin.mjs";

const pin = "455e63da2443849fd49534bededbeaf64a18641a";
const docker = `ARG AKHO_PLUGINS_SHA=${pin}\nARG AKHO_PLUGINS_SHA=${pin}\n`;
const ci = `ref: ${pin}\n`;

test("current Dockerfile and CI plugin pins agree", () => {
  assert.deepEqual(
    validatePluginPins(
      readFileSync("Dockerfile", "utf8"),
      readFileSync(".github/workflows/ci.yml", "utf8"),
    ),
    [],
  );
});

test("missing plugin pin fails", () => {
  assert.match(validatePluginPins("", ci).join(), /missing/);
  assert.match(validatePluginPins(docker, "").join(), /missing/);
});

test("invalid plugin revision fails", () => {
  assert.match(
    validatePluginPins("ARG AKHO_PLUGINS_SHA=main\n", ci).join(),
    /invalid/,
  );
  assert.match(validatePluginPins(docker, "ref: abc123\n").join(), /invalid/);
});

test("incompatible plugin revisions fail", () => {
  const other = "0".repeat(40);
  assert.match(
    validatePluginPins(docker, `ref: ${other}\n`).join(),
    /incompatible/,
  );
});
