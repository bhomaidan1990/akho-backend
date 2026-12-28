import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const sources = [
  "internal/protocol/core.ts",
  "internal/protocol/coreWebview.ts",
  "internal/protocol/ide.ts",
  "internal/protocol/ideWebview.ts",
  "internal/protocol/webview.ts",
  "protocol/core.ts",
];
const protocols = {};
for (const source of sources) {
  const text = readFileSync(join(repoDir, source), "utf8");
  const keys = new Set();
  for (const match of text.matchAll(
    /^\s{2}"?([A-Za-z0-9_/.-]+)"?\s*:\s*\[/gm,
  )) {
    keys.add(match[1]);
  }
  protocols[source] = [...keys].sort();
}
const all = [...new Set(Object.values(protocols).flat())].sort();
const contract = {
  name: "akho-backend-protocol",
  schemaVersion: 1,
  transport: {
    http: [
      "/healthz",
      "/api/workspaces",
      "/api/workspaces/:id/file",
      "/api/workspaces/:id/files",
    ],
    websocket: "/ws?workspace=<id>",
    auth: "Authorization: Bearer <token> or x-akho-token header",
  },
  envelope: {
    type: "object",
    required: ["messageType", "messageId"],
    properties: {
      messageType: { type: "string", minLength: 1, maxLength: 200 },
      messageId: { type: "string", minLength: 1, maxLength: 200 },
      data: {},
      schemaVersion: { type: "integer", const: 1 },
      engineGeneration: { type: "integer", minimum: 0 },
      workspaceId: { type: "string", minLength: 1, maxLength: 200 },
    },
  },
  messageTypes: all,
  protocols,
  serverMessages: ["akho/hello", "akho/engineState", "akho/error"],
};
const fixtures = {
  hello: {
    messageType: "akho/hello",
    messageId: "hello",
    data: {
      workspace: { id: "ws-example", path: "/workspace", name: "workspace" },
      schemaVersion: 1,
    },
    schemaVersion: 1,
  },
  streamChatRequest: {
    messageType: "llm/streamChat",
    messageId: "req-1",
    data: {
      messages: [{ role: "user", content: "hello" }],
      completionOptions: {},
    },
    schemaVersion: 1,
  },
  streamChatChunk: {
    messageType: "llm/streamChat",
    messageId: "req-1",
    data: {
      done: false,
      content: { role: "assistant", content: "hi" },
      status: "success",
    },
    schemaVersion: 1,
  },
  error: {
    messageType: "akho/error",
    messageId: "invalid",
    data: { error: "invalid envelope: malformed" },
    schemaVersion: 1,
  },
};
mkdirSync(join(repoDir, "contracts"), { recursive: true });
writeFileSync(
  join(repoDir, "contracts", "protocol.json"),
  JSON.stringify(contract, null, 2) + "\n",
);
writeFileSync(
  join(repoDir, "contracts", "fixtures.json"),
  JSON.stringify(fixtures, null, 2) + "\n",
);
console.log(`contracts: ${all.length} message types`);
