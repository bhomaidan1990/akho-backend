import { loadOptions } from "./configuration";
import { createBackendServer, installPluginSkills } from "./container";

export async function runApplication(): Promise<void> {
  installPluginSkills();
  const options = loadOptions();
  const backend = createBackendServer(options);
  const port = await backend.listen();
  console.error(`akho-backend listening on ${options.host}:${port}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void backend.close().then(() => process.exit(0)));
  }
}
