import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(
  readFileSync(join(root, "integration.json"), "utf8"),
);
const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
const failures = [];

function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(label);
}

function validateManifest() {
  check("manifest schemaVersion is 1", manifest.schemaVersion === 1);
  for (const name of ["frontend", "editor", "plugins", "extension"]) {
    const c = manifest.components?.[name];
    check(
      `${name} pin is a full commit SHA`,
      /^[0-9a-f]{40}$/.test(c?.sha ?? ""),
      c ? `${c.repo}@${c.sha.slice(0, 7)} (${c.branch})` : "missing",
    );
    check(
      `${name} repo and branch are recorded`,
      /^[\w.-]+\/[\w.-]+$/.test(c?.repo ?? "") && Boolean(c?.branch),
    );
  }
  check(
    "gateway image is pinned by digest",
    /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/.test(
      manifest.gateway?.image ?? "",
    ),
    manifest.gateway?.image,
  );
  for (const name of ["frontend", "editor"]) {
    const c = manifest.components[name];
    const context = `https://github.com/${c.repo}.git#${c.sha}`;
    check(
      `compose ${name} context matches manifest pin`,
      compose.includes(context),
      context,
    );
  }
  check(
    "compose gateway image matches manifest digest",
    compose.includes(manifest.gateway.image),
  );
  const gitRefs = [...compose.matchAll(/\.git#([^\s}]+)/g)].map((m) => m[1]);
  check(
    "compose has no moving git branch refs",
    gitRefs.length > 0 && gitRefs.every((ref) => /^[0-9a-f]{40}$/.test(ref)),
    gitRefs.map((ref) => ref.slice(0, 7)).join(", "),
  );
}

function fetchPin(repo, sha, dir) {
  execFileSync("git", ["init", "-q", dir], { stdio: "inherit" });
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "fetch",
      "-q",
      "--depth",
      "1",
      `https://github.com/${repo}.git`,
      sha,
    ],
    { stdio: "inherit" },
  );
  const head = execFileSync("git", ["-C", dir, "rev-parse", "FETCH_HEAD"], {
    encoding: "utf8",
  }).trim();
  return head;
}

function verifyRemote() {
  for (const [name, c] of Object.entries(manifest.components)) {
    const dir = mkdtempSync(join(tmpdir(), `akho-${name}-`));
    try {
      const head = fetchPin(c.repo, c.sha, dir);
      check(
        `${name} pinned SHA exists on GitHub`,
        head === c.sha,
        head.slice(0, 7),
      );
    } catch {
      check(`${name} pinned SHA exists on GitHub`, false, c.sha.slice(0, 7));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function fetchComponents(baseDir) {
  for (const name of ["plugins", "extension"]) {
    const c = manifest.components[name];
    const dir = join(
      baseDir,
      `akho-${name === "extension" ? "chrome-extension" : name}`,
    );
    const head = fetchPin(c.repo, c.sha, dir);
    execFileSync("git", ["-C", dir, "checkout", "-q", "FETCH_HEAD"], {
      stdio: "inherit",
    });
    check(`${name} fetched at manifest pin`, head === c.sha, dir);
  }
}

async function probe(url, expected) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  await res.arrayBuffer();
  return { ok: res.status === expected, status: res.status };
}

async function smokeLive() {
  const gateway = (
    process.env.AKHO_GATEWAY_URL ?? "http://127.0.0.1:8090"
  ).replace(/\/$/, "");
  const deadline =
    Date.now() + Number(process.env.AKHO_SMOKE_TIMEOUT_MS ?? 120000);
  let health;
  for (;;) {
    try {
      health = await probe(`${gateway}/healthz`, 200);
      if (health.ok) break;
    } catch {
      health = { ok: false, status: "unreachable" };
    }
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  check(
    "gateway /healthz",
    health.ok,
    `${gateway}/healthz -> ${health.status}`,
  );
  if (!health.ok) return;
  for (const [label, path] of [
    ["editor at gateway /", "/"],
    ["frontend chat at gateway /chat/", "/chat/"],
    ["authenticated API through gateway", "/api/workspaces"],
  ]) {
    try {
      const result = await probe(`${gateway}${path}`, 200);
      check(label, result.ok, `${path} -> ${result.status}`);
    } catch (error) {
      check(label, false, String(error.cause ?? error));
    }
  }
  if (process.env.AKHO_BACKEND_URL) {
    const backend = process.env.AKHO_BACKEND_URL.replace(/\/$/, "");
    try {
      const result = await probe(`${backend}/api/workspaces`, 401);
      check(
        "backend rejects unauthenticated API",
        result.ok,
        `-> ${result.status}`,
      );
    } catch (error) {
      check(
        "backend rejects unauthenticated API",
        false,
        String(error.cause ?? error),
      );
    }
  }
}

const args = process.argv.slice(2);
validateManifest();
if (args.includes("--dry-run")) {
  console.log("DRY RUN: no network, no Docker, manifest and compose only");
} else if (args.includes("--verify-remote")) {
  verifyRemote();
} else if (args[0] === "--fetch-components" && args[1]) {
  fetchComponents(args[1]);
} else if (args.length === 0) {
  await smokeLive();
} else {
  console.error(`Unknown arguments: ${args.join(" ")}`);
  console.error(
    "Usage: integration-smoke.mjs [--dry-run|--verify-remote|--fetch-components <dir>]",
  );
  process.exit(2);
}
if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("PASS: all integration checks passed");
