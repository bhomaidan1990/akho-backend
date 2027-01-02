import { describe, expect, it } from "vitest";

import { parsePlanMarkdown } from "./planAct";

const markdown = `# Demo plan

- [ ] a: First task
- [ ] b: Second task (depends: a)
`;

describe("plan markdown boundary", () => {
  it("parses checkbox tasks with dependencies", () => {
    const plan = parsePlanMarkdown(markdown);
    expect(plan.title).toBe("Demo plan");
    expect(plan.tasks.map((task) => task.id)).toEqual(["a", "b"]);
    expect(plan.tasks[1].dependencies).toEqual(["a"]);
  });

  it("rejects empty and whitespace-only plans", () => {
    expect(() => parsePlanMarkdown("")).toThrow(/no tasks/);
    expect(() => parsePlanMarkdown("  \n\n  ")).toThrow(/no tasks/);
    expect(() => parsePlanMarkdown("# Title only\n")).toThrow(/no tasks/);
  });

  it("rejects duplicate, missing, and cyclic dependencies", () => {
    expect(() =>
      parsePlanMarkdown("# T\n\n- [ ] a: One\n- [ ] a: Two\n"),
    ).toThrow();
    expect(() =>
      parsePlanMarkdown("# T\n\n- [ ] a: One (depends: missing)\n"),
    ).toThrow();
    expect(() =>
      parsePlanMarkdown(
        "# T\n\n- [ ] a: One (depends: b)\n- [ ] b: Two (depends: a)\n",
      ),
    ).toThrow();
  });

  it("preserves completion, acceptance, capabilities, kind, and context", () => {
    const plan = parsePlanMarkdown(`# Demo

- [x] a: First task
  - acceptance: tests pass; evidence cited
  - capabilities: read_file, grep_search
- [ ] b: Implement it (depends: a)
  - acceptance: behavior verified
  - capabilities: read_file, edit_file
  - kind: write
  - context: Keep the existing permission gate.
  - vision: true
`);
    expect(plan.tasks[0].status).toBe("completed");
    expect(plan.tasks[0].acceptanceCriteria).toEqual([
      "tests pass",
      "evidence cited",
    ]);
    expect(plan.tasks[0].requiredCapabilities).toEqual([
      "read_file",
      "grep_search",
    ]);
    expect(plan.tasks[1].status).toBe("pending");
    expect(plan.tasks[1].kind).toBe("write");
    expect(plan.tasks[1].requiresVision).toBe(true);
    expect(plan.tasks[1].acceptanceCriteria).toEqual(["behavior verified"]);
    expect(plan.tasks[1].prompt).toContain(
      "Keep the existing permission gate.",
    );
  });
});
