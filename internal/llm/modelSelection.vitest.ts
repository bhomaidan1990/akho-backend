import { describe, expect, it } from "vitest";
import {
  auditSlugOnlyRecords,
  deriveModelIdentities,
  formatModelDisplay,
  migrateSlugOnlyRecord,
  modelMatchesSelection,
  resolveRoutedSlug,
  stableRecordKey,
} from "./modelSelection";

const uuid = "11111111-2222-3333-4444-555555555555";
const ctx = { provider: "llamarack", origin: "local", endpointId: "endpoint-a" };

describe("stable endpoint plus Instance UUID identity #99", () => {
  it("rename keeps worker affinity history record key, old slug not routed", () => {
    const before = deriveModelIdentities([{ id: "old-slug", instance_uuid: uuid, display_name: "Model One" }], ctx);
    const after = deriveModelIdentities([{ id: "new-slug", instance_uuid: uuid, display_name: "Model One" }], ctx);
    expect(before[0].id).toBe(stableRecordKey("endpoint-a", uuid));
    expect(after[0].id).toBe(before[0].id);
    const records = [{ endpointId: "endpoint-a", instanceId: uuid, slug: "old-slug", kind: "affinity" }];
    expect(records[0].endpointId + records[0].instanceId).toContain(uuid);
    expect(resolveRoutedSlug(after, "new-slug")).toBe("new-slug");
    expect(resolveRoutedSlug(after, after[0].id)).toBe("new-slug");
    expect(resolveRoutedSlug(after, "old-slug")).toBeUndefined();
    expect(formatModelDisplay(after[0])).toContain("new-slug");
  });
  it("same UUID on another endpoint is a different record", () => {
    const a = deriveModelIdentities([{ id: "s", instance_uuid: uuid }], ctx);
    const b = deriveModelIdentities([{ id: "s", instance_uuid: uuid }], { ...ctx, endpointId: "endpoint-b" });
    expect(a[0].id).not.toBe(b[0].id);
  });
  it("slug-only records audited, migrated when live, tolerated when stale", () => {
    const identities = deriveModelIdentities([{ id: "live-slug", instance_uuid: uuid }], ctx);
    const records = [
      { slug: "live-slug" },
      { slug: "gone-slug" },
      { endpointId: "endpoint-a", instanceId: uuid, slug: "live-slug" },
    ];
    expect(auditSlugOnlyRecords(records)).toHaveLength(2);
    expect(migrateSlugOnlyRecord(records[0], identities, "endpoint-a")).toMatchObject({ identityState: "migrated", instanceId: uuid });
    expect(migrateSlugOnlyRecord(records[1], identities, "endpoint-a").identityState).toBe("tolerated-slug-only");
    expect(migrateSlugOnlyRecord(records[2], identities, "endpoint-a").identityState).toBe("stable");
  });
  it("generic local names match only an explicit legacy alias, never any local model", () => {
    const model = {
      title: "Example",
      model: "example-1-2b",
      origin: "local",
      providerName: "llamarack",
      modelIdentity: deriveModelIdentities([{ id: "example-1-2b", instance_uuid: uuid }], ctx)[0],
    };
    expect(modelMatchesSelection(model, "Local-OpenAI")).toBe(false);
    expect(modelMatchesSelection(model, "LlamaRack/llama.cpp")).toBe(false);
    expect(modelMatchesSelection({ ...model, legacyAliases: ["Local-OpenAI"] }, "Local-OpenAI")).toBe(true);
  });
});
