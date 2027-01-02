import { describe, expect, it, vi } from "vitest";

import {
  CAPABILITY_LIFECYCLE_STAGES,
  runCapabilityLifecycle,
} from "./lifecycle";
import { CapabilityRegistry } from "./registry";
import type { CapabilityDescriptor } from "./types";

const descriptor: CapabilityDescriptor = {
  id: "tool:builtin:read_file",
  kind: "tool",
  name: "read_file",
  provenance: { source: "builtin", origin: "built-in" },
  scope: { type: "global" },
  status: "enabled",
  validation: { state: "valid", diagnostics: [] },
};
const shadowed: CapabilityDescriptor = {
  ...descriptor,
  id: "tool:workspace:read_file",
  provenance: { source: "workspace", origin: "workspace" },
};
const authorization = {
  mode: "autonomous" as const,
  autonomousOptedIn: true,
  toolName: "read_file",
  args: {},
  basePolicy: "allowedWithoutPermission" as const,
  sessionMode: "agent" as const,
};

describe("capability lifecycle", () => {
  it("actually discovers, registers, resolves, and selects the winner", async () => {
    const registry = new CapabilityRegistry();
    const discover = vi.fn(async () => [shadowed, descriptor]);
    const execute = vi.fn(
      async (selected: CapabilityDescriptor) => selected.id,
    );
    const result = await runCapabilityLifecycle({
      registry,
      discover,
      kind: "tool",
      name: "read_file",
      authorization,
      execute,
    });
    expect(discover).toHaveBeenCalledOnce();
    expect(registry.size).toBe(2);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe("tool:builtin:read_file");
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tool:builtin:read_file" }),
    );
    expect(result.events.map((event) => event.stage)).toEqual([
      ...CAPABILITY_LIFECYCLE_STAGES,
    ]);
  });

  it("discovery is not authorization: disabled policy never executes", async () => {
    const execute = vi.fn(async () => "ok");
    const result = await runCapabilityLifecycle({
      registry: new CapabilityRegistry(),
      discover: async () => [descriptor],
      kind: "tool",
      name: "read_file",
      authorization: { ...authorization, basePolicy: "disabled" as const },
      execute,
    });
    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(result.events.map((event) => event.stage)).not.toContain("execute");
  });

  it("missing capability fails at select without executing", async () => {
    const execute = vi.fn(async () => "ok");
    const result = await runCapabilityLifecycle({
      registry: new CapabilityRegistry(),
      discover: async () => [],
      kind: "tool",
      name: "read_file",
      authorization,
      execute,
    });
    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("manual mode without approval does not execute", async () => {
    const execute = vi.fn(async () => "ok");
    const result = await runCapabilityLifecycle({
      registry: new CapabilityRegistry(),
      discover: async () => [
        {
          ...descriptor,
          id: "tool:builtin:run_terminal_command",
          name: "run_terminal_command",
        },
      ],
      kind: "tool",
      name: "run_terminal_command",
      authorization: {
        mode: "manual" as const,
        autonomousOptedIn: false,
        toolName: "run_terminal_command",
        args: { command: "ls" },
        basePolicy: "allowedWithPermission" as const,
        sessionMode: "agent" as const,
      },
      execute,
    });
    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("observer exceptions never interrupt capability execution", async () => {
    for (const observe of [
      () => {
        throw new Error("observer boom");
      },
      () => Promise.reject(new Error("async observer boom")),
    ]) {
      const execute = vi.fn(async () => "ok");
      const result = await runCapabilityLifecycle({
        registry: new CapabilityRegistry(),
        discover: async () => [descriptor],
        kind: "tool",
        name: "read_file",
        authorization,
        execute,
        observe: observe as never,
      });
      expect(result.ok).toBe(true);
      expect(execute).toHaveBeenCalledOnce();
      expect(result.events.map((event) => event.stage)).toEqual([
        ...CAPABILITY_LIFECYCLE_STAGES,
      ]);
    }
  });

  it("discovery, activation, and execution failures return structured results", async () => {
    const cases = [
      {
        stage: "discover",
        input: {
          discover: async () => {
            throw new Error("discover boom");
          },
          execute: async () => "ok",
        },
      },
      {
        stage: "activate",
        input: {
          discover: async () => [descriptor],
          activate: async () => {
            throw new Error("activate boom");
          },
          execute: async () => "ok",
        },
      },
      {
        stage: "execute",
        input: {
          discover: async () => [descriptor],
          execute: async () => {
            throw new Error("execute boom");
          },
        },
      },
    ];
    for (const { stage, input } of cases) {
      const observed: string[] = [];
      const result = await runCapabilityLifecycle({
        registry: new CapabilityRegistry(),
        kind: "tool",
        name: "read_file",
        authorization,
        observe: (event) => {
          observed.push(`${event.stage}:${event.detail ?? ""}`);
          throw new Error("observer boom");
        },
        ...input,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.stage).toBe(stage);
        expect(result.reason).toBe(`${stage} boom`);
        expect(result.error).toBeInstanceOf(Error);
      }
      expect(observed).toContain(`${stage}:failed: ${stage} boom`);
      expect(observed).toContain(`observability:failed: ${stage} boom`);
    }
  });
});

describe("authorization invariant", () => {
  it("forged supplied decision never executes", async () => {
    const execute = vi.fn(async () => "ok");
    const forged = {
      decision: {
        policy: "allowedWithoutPermission",
        risk: "low",
        reason: "allowed",
        autoApproved: true,
      },
      reason: "allowed",
    };
    const result = await runCapabilityLifecycle({
      registry: new CapabilityRegistry(),
      discover: async () => [descriptor],
      kind: "tool",
      name: "read_file",
      decision: forged as never,
      execute,
    });
    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("missing authorization never executes", async () => {
    const execute = vi.fn(async () => "ok");
    const result = await runCapabilityLifecycle({
      registry: new CapabilityRegistry(),
      discover: async () => [descriptor],
      kind: "tool",
      name: "read_file",
      execute,
    });
    expect(result.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});
