import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function validatePluginPins(dockerfile, ci) {
  const errors = [];
  const dockerPins = [
    ...dockerfile.matchAll(/^ARG AKHO_PLUGINS_SHA=([^\s]+)/gm),
  ].map((match) => match[1]);
  const ciPins = [...ci.matchAll(/ref:\s*([0-9a-fA-F]+)/g)].map(
    (match) => match[1],
  );
  if (dockerPins.length === 0)
    errors.push("missing AKHO_PLUGINS_SHA pin in Dockerfile");
  if (ciPins.length === 0) errors.push("missing akho-plugins ref pin in CI");
  for (const pin of [...dockerPins, ...ciPins]) {
    if (!/^[0-9a-f]{40}$/.test(pin))
      errors.push(`invalid plugin revision pin: ${pin}`);
  }
  const unique = [...new Set([...dockerPins, ...ciPins])];
  if (unique.length > 1) {
    errors.push(`incompatible plugin revision pins: ${unique.join(", ")}`);
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = validatePluginPins(
    readFileSync("Dockerfile", "utf8"),
    readFileSync(".github/workflows/ci.yml", "utf8"),
  );
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("plugin pin check PASS");
}
