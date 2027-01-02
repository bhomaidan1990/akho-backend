import { expect, test } from "vitest";
import {
  BuiltInToolNames,
  CLIENT_TOOLS_IMPLS,
} from "../internal/tools/builtIn";
import { callBuiltInTool } from "./callTool";
import {
  getBaseToolDefinitions,
  getConfigDependentToolDefinitions,
} from "./index";

test("every advertised built-in tool can be dispatched", async () => {
  const ide = {
    browserRequest: () => {},
    readFileBinary: () => {},
    getWorkspaceDirs: async () => [],
  };
  const advertised = await Promise.all(
    ["", "claude-sonnet-4-5"].map((modelName) =>
      getConfigDependentToolDefinitions({
        rules: [],
        enableExperimentalTools: true,
        enableSkillCatalog: true,
        enableToolOutputCompression: true,
        isRemote: false,
        modelName,
        ide: ide as any,
      }),
    ),
  );
  const names = new Set(
    [...getBaseToolDefinitions(), ...advertised.flat()]
      .map((tool) => tool.function.name)
      .filter((name) => name !== BuiltInToolNames.CallMcpTool),
  );

  const missing: string[] = [];
  for (const name of names) {
    await callBuiltInTool(name, {}, {} as any).catch((error: Error) => {
      if (error.message === `Tool "${name}" not found`) missing.push(name);
    });
  }

  expect(names).toContain(BuiltInToolNames.ViewRepoMap);
  // Exact registry: advertised tools the server cannot dispatch must be
  // precisely the declared client implementations, no drift either way.
  expect(missing.sort()).toEqual(
    CLIENT_TOOLS_IMPLS.filter((name) => names.has(name)).sort(),
  );
});
