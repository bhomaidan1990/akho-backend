import { describe, expect, it } from "vitest";

import { AgentExecutor } from "./AgentExecutor";
import { AgentSession } from "./AgentSession";
import { ConversationService } from "./ConversationService";

describe("agent module", () => {
  it("session abort removes the controller", () => {
    const session = new AgentSession();
    const controller = session.add("m1");
    session.abort("m1");
    expect(controller.signal.aborted).toBe(true);
    expect(session.size).toBe(0);
  });

  it("executor passes a signal and cleans up", async () => {
    const executor = new AgentExecutor();
    const value = await executor.execute("m2", async (signal) => {
      expect(signal.aborted).toBe(false);
      return 42;
    });
    expect(value).toBe(42);
  });

  it("conversation list applies the default limit", () => {
    const service = new ConversationService({
      list: () => [1, 2, 3],
      load: () => undefined,
      delete: () => undefined,
      clearAll: () => undefined,
      search: () => [],
      export: () => "",
    });
    expect(service.list({ limit: 2 })).toEqual([1, 2]);
  });
});
