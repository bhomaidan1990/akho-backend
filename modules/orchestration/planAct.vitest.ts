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
});
