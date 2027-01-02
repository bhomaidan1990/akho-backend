import { expect, test } from "vitest";
import { BuiltInToolNames } from "../internal/tools/builtIn";
import { getConfigDependentToolDefinitions } from "./index";

test("searchWeb tool is always available", async () => {
  const tools = await getConfigDependentToolDefinitions({
    rules: [],
    enableExperimentalTools: false,
    isRemote: false,
    modelName: "",
    ide: {} as any,
  });

  const searchWebTool = tools.find(
    (tool) => tool.function.name === BuiltInToolNames.SearchWeb,
  );
  expect(searchWebTool).toBeDefined();
  expect(searchWebTool?.displayTitle).toBe("Search Web");
});

test("Agent-Reach research tool is opt-in and disabled by default", async () => {
  const base = {
    rules: [],
    enableExperimentalTools: false,
    isRemote: false,
    modelName: "",
    ide: {} as any,
  };
  const disabled = await getConfigDependentToolDefinitions(base);
  expect(
    disabled.some((tool) => tool.function.name === BuiltInToolNames.AgentReachResearch),
  ).toBe(false);

  const enabled = await getConfigDependentToolDefinitions({
    ...base,
    enableAgentReachResearch: true,
  });
  const research = enabled.find(
    (tool) => tool.function.name === BuiltInToolNames.AgentReachResearch,
  );
  expect(research).toBeDefined();
  expect(research?.defaultToolPolicy).toBe("allowedWithPermission");
  expect(research?.readonly).toBe(false);
});
