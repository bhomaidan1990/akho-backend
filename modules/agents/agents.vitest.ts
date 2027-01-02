import { describe, expect, it } from "vitest";

import { AgentExecutor } from "./AgentExecutor";
import { AgentLifecycle } from "./AgentLifecycle";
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

  it("replacing a controller aborts the old one and keeps the new one tracked", () => {
    const session = new AgentSession();
    const first = session.add("worker-1");
    const second = session.add("worker-1");
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(session.get("worker-1")).toBe(second);
    expect(session.size).toBe(1);
    session.abort("worker-1");
    expect(second.signal.aborted).toBe(true);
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
      list: () =>
        [{ sessionId: "a" }, { sessionId: "b" }, { sessionId: "c" }] as never,
      load: () => ({
        history: [],
        title: "",
        workspaceDirectory: "",
        sessionId: "a",
      }),
      delete: () => undefined,
      clearAll: () => undefined,
      search: () => [],
      export: () => ({ filename: "x.md", content: "" }),
    });
    expect(service.list({ limit: 2 }).map((entry) => entry.sessionId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("lifecycle handles synchronous and asynchronous start failures alike", async () => {
    const errors: string[] = [];
    const lifecycle = new AgentLifecycle((error) =>
      errors.push((error as Error).message),
    );
    expect(() =>
      lifecycle.start({
        start: () => {
          throw new Error("sync boom");
        },
      }),
    ).not.toThrow();
    lifecycle.start({
      start: async () => {
        throw new Error("async boom");
      },
    });
    lifecycle.start(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toEqual(["sync boom", "async boom"]);
  });
});
