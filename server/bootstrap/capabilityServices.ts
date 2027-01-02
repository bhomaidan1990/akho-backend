import { IPC_SCHEMA_VERSION } from "../../shared/contracts/envelope";
import { CAPABILITY_KINDS } from "../../modules/capabilities/types";
import { HOST_WARNING } from "../../modules/workspaces/registry";
import { configuredLlamarackApiBase, LLAMARACK_SECRET_NAME, LLAMARACK_SECRET_REF, localInferenceHasKey } from "../../internal/llm/localInference";

export const BINARY_TYPES: Record<
  string,
  { contentType: string; magic: (b: Uint8Array) => boolean }
> = {
  png: {
    contentType: "image/png",
    magic: (b) => b[0] === 0x89 && b[1] === 0x50,
  },
  jpg: {
    contentType: "image/jpeg",
    magic: (b) => b[0] === 0xff && b[1] === 0xd8,
  },
  jpeg: {
    contentType: "image/jpeg",
    magic: (b) => b[0] === 0xff && b[1] === 0xd8,
  },
  gif: {
    contentType: "image/gif",
    magic: (b) => String.fromCharCode(...b.slice(0, 3)) === "GIF",
  },
  webp: {
    contentType: "image/webp",
    magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "RIFF",
  },
  pdf: {
    contentType: "application/pdf",
    magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "%PDF",
  },
};

export function capabilities() {
  return {
    schemaVersion: IPC_SCHEMA_VERSION,
    pairing: true,
    capabilityKinds: CAPABILITY_KINDS,
    websocketSubprotocol: "akho.v1",
    fileRename: true,
    fileDelete: true,
    fileBinary: Object.keys(BINARY_TYPES),
    git: {
      actions: [
        "state",
        "diff",
        "commitDiff",
        "stage",
        "unstage",
        "stageHunk",
        "unstageHunk",
        "commit",
        "switchBranch",
      ],
      deferred: [
        "discard",
        "deleteUntracked",
        "discardHunk",
        "fetch",
        "pull",
        "push",
        "stashPush",
        "stashApply",
        "stashPop",
        "stashDrop",
      ],
      reason:
        "Destructive and network git actions need a native confirmation and credential channel the HTTP API does not have.",
    },
    shell: {
      argv: true,
      rawShell: true,
      terminal: true,
      cancel: true,
      reason:
        "Terminal is a user-opened raw PTY shell in the workspace, VSCode behavior.",
    },
    ssh: {
      status: true,
      connect: true,
      reason:
        "SSH hosts are listed from the mounted host SSH config and connect only on explicit request. The host filesystem mount already exposes SSH keys to the agent, see the Open Folder warning.",
    },
    hostFilesystem: { browse: true, warning: HOST_WARNING },
    secretStore: { encryptedAtRest: true },
    localInference: (() => {
      const apiBase = configuredLlamarackApiBase();
      return {
        provider: "llamarack",
        apiBase,
        inferenceUrl: apiBase,
        configured: Boolean(apiBase),
        hasKey: localInferenceHasKey(),
        secretName: LLAMARACK_SECRET_NAME,
        secretRef: LLAMARACK_SECRET_REF,
      };
    })(),
  };
}
