import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { validatePluginPins } from "./check-plugin-pin.mjs";

const pin = "455e63da2443849fd49534bededbeaf64a18641a";
const docker = `ARG AKHO_PLUGINS_VERSION=0.1.1\nARG AKHO_PLUGINS_SHA=${pin}\nARG AKHO_PLUGINS_VERSION=0.1.1\nARG AKHO_PLUGINS_SHA=${pin}\n`;
const ci = `ref: ${pin}\n`;

test("current Dockerfile and CI plugin pins agree", () => {
  assert.deepEqual(
    validatePluginPins(
      readFileSync("Dockerfile", "utf8"),
      readFileSync(".github/workflows/ci.yml", "utf8"),
      { version: "0.1.1" },
      { version: "0.1.1" },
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

test("plugin version compatibility is validated", () => {
  assert.deepEqual(
    validatePluginPins(docker, ci, { version: "0.1.1" }, { version: "0.1.1" }),
    [],
  );
  assert.match(
    validatePluginPins(docker, ci, { version: "0.2.0" }).join(),
    /incompatible plugin version in plugin\.json/,
  );
  assert.match(
    validatePluginPins(docker, ci, { version: "0.1.1" }, {}).join(),
    /missing plugin version in registry\.json/,
  );
  assert.match(
    validatePluginPins(docker, ci, "not json").join(),
    /not valid JSON/,
  );
});

test("missing, invalid, and incompatible plugin version pins fail", () => {
  assert.match(
    validatePluginPins(`ARG AKHO_PLUGINS_SHA=${pin}\n`, ci).join(),
    /missing AKHO_PLUGINS_VERSION/,
  );
  assert.match(
    validatePluginPins(
      `ARG AKHO_PLUGINS_VERSION=latest\nARG AKHO_PLUGINS_SHA=${pin}\n`,
      ci,
    ).join(),
    /invalid plugin version/,
  );
  assert.match(
    validatePluginPins(docker + "ARG AKHO_PLUGINS_VERSION=0.2.0\n", ci).join(),
    /incompatible plugin version pins/,
  );
});

test("missing plugin manifests fail", () => {
  assert.match(
    validatePluginPins(docker, ci).join(),
    /missing plugin plugin\.json/,
  );
  assert.match(
    validatePluginPins(docker, ci, { version: "0.1.1" }).join(),
    /missing plugin registry\.json/,
  );
  assert.match(
    validatePluginPins(docker, ci, undefined, { version: "0.1.1" }).join(),
    /missing plugin plugin\.json/,
  );
});
