import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runApplication } from "./bootstrap/application";

export * from "./bootstrap/container";
export { loadOptions, type ServerOptions } from "./bootstrap/configuration";

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void runApplication();
}
