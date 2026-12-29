import { describe, expect, it } from "vitest";
import { editExistingFileImpl, multiEditImpl, singleFindAndReplaceImpl } from "./editFile";

function fakeExtras(files: Record<string, string>) {
  return {
    ide: {
      getWorkspaceDirs: async () => ["file:///ws"],
      fileExists: async (uri: string) => uri.replace("file:///ws/", "") in files,
      readFile: async (uri: string) => files[uri.replace("file:///ws/", "")],
      writeFile: async (uri: string, content: string) => { files[uri.replace("file:///ws/", "")] = content; },
      saveFile: async () => undefined,
    },
  } as any;
}

describe("backend edit tools", () => {
  it("single_find_and_replace edits a unique string", async () => {
    const files = { "a.txt": "hello e2e\n" };
    await singleFindAndReplaceImpl({ filepath: "a.txt", old_string: "hello e2e", new_string: "hello qwen4" }, fakeExtras(files));
    expect(files["a.txt"]).toBe("hello qwen4\n");
  });
  it("single_find_and_replace rejects ambiguous and missing strings", async () => {
    const files = { "a.txt": "x x\n" };
    await expect(singleFindAndReplaceImpl({ filepath: "a.txt", old_string: "x", new_string: "y" }, fakeExtras(files))).rejects.toThrow(/occurs 2 times/);
    await expect(singleFindAndReplaceImpl({ filepath: "a.txt", old_string: "zzz", new_string: "y" }, fakeExtras(files))).rejects.toThrow(/not found/);
  });
  it("edit_existing_file writes full content and rejects placeholders", async () => {
    const files = { "a.txt": "old\n" };
    await editExistingFileImpl({ filepath: "a.txt", changes: "new\n" }, fakeExtras(files));
    expect(files["a.txt"]).toBe("new\n");
    await expect(editExistingFileImpl({ filepath: "a.txt", changes: "// ... existing code ..." }, fakeExtras(files))).rejects.toThrow(/placeholder/);
  });
  it("multi_edit applies edits in order", async () => {
    const files = { "a.txt": "one two\n" };
    await multiEditImpl({ filepath: "a.txt", edits: [{ old_string: "one", new_string: "1" }, { old_string: "two", new_string: "2" }] }, fakeExtras(files));
    expect(files["a.txt"]).toBe("1 2\n");
  });
});
