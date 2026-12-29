import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverHooks, fireHooks } from "../main/hooks.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "akho-hooks-"));
  mkdirSync(join(dir, "hooks"));
  writeFileSync(
    join(dir, "hooks", "record.sh"),
    "#!/bin/sh\ncat > hook-payload.json\n echo fired >> hook-fired.txt\n",
  );
  writeFileSync(
    join(dir, "hooks", "fail.sh"),
    "#!/bin/sh\necho broken-hook >&2\nexit 3\n",
  );
  chmodSync(join(dir, "hooks", "record.sh"), 0o755);
  chmodSync(join(dir, "hooks", "fail.sh"), 0o755);
  writeFileSync(
    join(dir, "hooks.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [{ command: "./hooks/record.sh" }],
        Stop: [{ command: "./hooks/fail.sh" }],
        Bogus: [{ command: "./hooks/record.sh" }],
      },
    }),
  );
  return dir;
}

test("hooks discovered, untrusted not run, trusted fires, failure legible", async () => {
  const dir = fixture();
  const dirs = [{ dir, source: "user" }];
  const discovered = discoverHooks(dirs, new Set());
  assert.equal(discovered.length, 3);
  assert.match(discovered.find((h) => h.event === "Bogus")!.error!, /Unknown hook event/);
  const untrusted = await fireHooks(discovered, dirs, "SessionStart", { a: 1 }, dir);
  assert.equal(untrusted[0].ok, false);
  assert.match(untrusted[0].error!, /trust it explicitly/);
  const trusted = new Set(discovered.filter((h) => h.valid).map((h) => h.id));
  const fired = await fireHooks(
    discoverHooks(dirs, trusted),
    dirs,
    "SessionStart",
    { a: 1 },
    dir,
  );
  assert.equal(fired[0].ok, true);
  assert.equal(readFileSync(join(dir, "hook-fired.txt"), "utf8"), "fired\n");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "hook-payload.json"), "utf8")), { a: 1 });
  const failed = await fireHooks(discoverHooks(dirs, trusted), dirs, "Stop", {}, dir);
  assert.equal(failed[0].ok, false);
  assert.equal(failed[0].exitCode, 3);
  assert.match(failed[0].error!, /exited 3: broken-hook/);
});
