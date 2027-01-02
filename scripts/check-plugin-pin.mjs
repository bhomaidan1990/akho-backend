import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function validatePluginPins(dockerfile, ci, pluginManifest, registry) {
  const errors = [];
  const dockerPins = [
    ...dockerfile.matchAll(/^ARG AKHO_PLUGINS_SHA=([^\s]+)/gm),
  ].map((match) => match[1]);
  const dockerVersions = [
    ...dockerfile.matchAll(/^ARG AKHO_PLUGINS_VERSION=([^\s]+)/gm),
  ].map((match) => match[1]);
  const ciPins = [...ci.matchAll(/ref:\s*([0-9a-fA-F]+)/g)].map(
    (match) => match[1],
  );
  if (dockerPins.length === 0)
    errors.push("missing AKHO_PLUGINS_SHA pin in Dockerfile");
  if (dockerVersions.length === 0)
    errors.push("missing AKHO_PLUGINS_VERSION pin in Dockerfile");
  if (ciPins.length === 0) errors.push("missing akho-plugins ref pin in CI");
  for (const pin of [...dockerPins, ...ciPins]) {
    if (!/^[0-9a-f]{40}$/.test(pin))
      errors.push(`invalid plugin revision pin: ${pin}`);
  }
  const unique = [...new Set([...dockerPins, ...ciPins])];
  if (unique.length > 1) {
    errors.push(`incompatible plugin revision pins: ${unique.join(", ")}`);
  }
  for (const version of dockerVersions) {
    if (!/^\d+\.\d+\.\d+$/.test(version))
      errors.push(`invalid plugin version pin: ${version}`);
  }
  const uniqueVersions = [...new Set(dockerVersions)];
  if (uniqueVersions.length > 1) {
    errors.push(
      `incompatible plugin version pins: ${uniqueVersions.join(", ")}`,
    );
  }
  const expectedVersion = uniqueVersions[0];
  for (const [label, manifest] of [
    ["plugin.json", pluginManifest],
    ["registry.json", registry],
  ]) {
    if (manifest === undefined) {
      errors.push(`missing plugin ${label}`);
      continue;
    }
    let parsed;
    try {
      parsed = typeof manifest === "string" ? JSON.parse(manifest) : manifest;
    } catch {
      errors.push(`invalid plugin ${label}: not valid JSON`);
      continue;
    }
    if (!parsed || typeof parsed.version !== "string") {
      errors.push(`missing plugin version in ${label}`);
    } else if (expectedVersion && parsed.version !== expectedVersion) {
      errors.push(
        `incompatible plugin version in ${label}: ${parsed.version} does not match pinned ${expectedVersion}`,
      );
    }
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pluginDir = process.argv[2] ?? ".ci/akho-plugins";
  const readIfPresent = (name) => {
    const file = join(pluginDir, name);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  };
  const errors = validatePluginPins(
    readFileSync("Dockerfile", "utf8"),
    readFileSync(".github/workflows/ci.yml", "utf8"),
    readIfPresent("plugin.json"),
    readIfPresent("registry.json"),
  );
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("plugin pin check PASS");
}
