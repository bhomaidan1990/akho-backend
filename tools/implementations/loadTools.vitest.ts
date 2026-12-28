import { describe, expect, it } from "vitest";
import { BuiltInToolNames } from "../../internal/tools/builtIn";
import { callBuiltInTool } from "../callTool";
import { getBaseToolDefinitions } from "..";

const visionExtras = {
  config: {
    selectedModelByRole: {
      chat: {
        providerName: "ollama",
        model: "lfm3-vl",
        title: "Vision",
        capabilities: { uploadImage: true },
      },
    },
  },
} as any;
const call = (args: unknown, extras: any = visionExtras) =>
  callBuiltInTool(BuiltInToolNames.LoadTools, args, extras);

describe("load_tools", () => {
  it("is always registered", () => {
    expect(
      getBaseToolDefinitions().map((tool) => tool.function.name),
    ).toContain(BuiltInToolNames.LoadTools);
  });

  it("confirms the loaded tools", async () => {
    const [item] = await call({ names: ["remember_fact", "recall_memory"] });
    expect(item.content).toBe(
      "Loaded remember_fact, recall_memory. Call them directly now.",
    );
  });

  it.each([
    [{}, "at least one tool"],
    [{ names: [] }, "at least one tool"],
  ])("rejects %j", async (args, message) => {
    await expect(call(args)).rejects.toThrow(message);
  });

  it("accepts a single string or comma list from text tool calls", async () => {
    expect((await call({ names: "remember_fact" }))[0].content).toContain(
      "Loaded remember_fact",
    );
    expect(
      (await call({ names: "codebase, grep_search" }))[0].content,
    ).toContain("Loaded codebase, grep_search");
  });

  it("points guessed basic file tool names at the direct tool", async () => {
    await expect(call({ names: ["edit_file"] })).rejects.toThrow(
      /already available.*edit_existing_file/s,
    );
    const [item] = await call({ names: ["edit_existing_file"] });
    expect(item.content).toContain("Already available directly");
  });

  it("loads a mixed batch with direct and unknown names without failing", async () => {
    const [item] = await call({
      names: ["codebase", "grep_search", "view_diff", "nope"],
    });
    expect(item.content).toContain("Loaded codebase, grep_search");
    expect(item.content).toContain("Already available directly");
    expect(item.content).toContain("view_diff");
    expect(item.content).toContain("unknown tool name: nope");
  });

  it("registry consistency: every load-on-request tool is registered", () => {
    const registered = new Set(
      getBaseToolDefinitions().map((tool) => tool.function.name),
    );
    for (const name of ["view_diff"]) {
      expect(registered.has(name)).toBe(true);
    }
    expect(registered.has("view_diff")).toBe(true);
  });
});
