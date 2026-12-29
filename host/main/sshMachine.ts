import type { SshConnection, SshStatus } from "../../internal/editor.ts";
import { sshEndpoint, validateSsh, watchOllamaSsh } from "./ollamaSsh.ts";

export interface SshConnectInput {
  host?: string;
  user?: string;
  sshPort?: number;
  remotePort?: number;
  localPort?: number;
  startOllama?: boolean;
  name?: string;
  mode?: string;
}

export interface SshMachineStatus {
  capability: true;
  state: SshStatus["state"];
  detail: string;
  name?: string;
  host?: string;
  user?: string;
  remotePort?: number;
  localPort?: number;
  endpoint?: string;
  models: string[];
  authRequired?: boolean;
  approvalUrl?: string;
}

interface Watcher {
  status: SshStatus;
  stop(): Promise<void>;
}

export class SshMachineManager {
  private watcher: Watcher | undefined;
  private statusValue: SshStatus = {
    state: "disconnected",
    detail: "SSH is down. Connect a machine explicitly to discover its models.",
  };
  private models: string[] = [];
  private connection: SshConnection | undefined;
  private name: string | undefined;
  private generation = 0;
  private wasConnected = false;

  private hooks: {
    onConnected: (endpoint: string, name: string) => void;
    onDisconnected: (name: string | undefined) => void;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
  };

  constructor(hooks: SshMachineManager["hooks"]) {
    this.hooks = hooks;
  }

  status(): SshMachineStatus {
    const connected = this.statusValue.state === "connected";
    const managed =
      this.connection?.mode === "managed" ? this.connection : undefined;
    return {
      capability: true,
      state: this.statusValue.state,
      detail: this.statusValue.detail,
      name: this.name,
      host: managed?.host,
      user: managed?.user,
      remotePort: managed?.remotePort,
      localPort: this.statusValue.port,
      endpoint:
        connected && this.statusValue.port
          ? sshEndpoint(this.statusValue.port)
          : undefined,
      models: connected ? [...this.models] : [],
      authRequired: this.statusValue.authRequired,
      approvalUrl: this.statusValue.approvalUrl,
    };
  }

  async connect(input: SshConnectInput): Promise<SshMachineStatus> {
    const connection = validateSsh(
      input.mode === "existing"
        ? { mode: "existing", localPort: Number(input.localPort) }
        : {
            mode: "managed",
            host: String(input.host ?? ""),
            user: input.user || undefined,
            sshPort: input.sshPort ? Number(input.sshPort) : undefined,
            remotePort: Number(input.remotePort ?? 11434),
            localPort: input.localPort ? Number(input.localPort) : undefined,
            autoConnect: false,
            startOllama: input.startOllama === true,
          },
    );
    await this.disconnect(false);
    const generation = ++this.generation;
    this.connection = connection;
    this.name =
      input.name?.trim() ||
      (connection.mode === "managed" ? connection.host : "SSH machine");
    this.models = [];
    this.statusValue = { state: "connecting", detail: "Connecting..." };
    const env = this.hooks.env ?? process.env;
    const fetchFn = this.hooks.fetchFn ?? fetch;
    let announced = false;
    this.watcher = watchOllamaSsh(
      connection,
      new Set(),
      async (url) => {
        try {
          const response = await fetchFn(`${url}/api/tags`, {
            signal: AbortSignal.timeout(4000),
          });
          if (!response.ok) return null;
          const body: any = await response.json();
          const names = (body.models ?? [])
            .map((model: any) => model?.name)
            .filter((name: unknown) => typeof name === "string" && name);
          if (generation === this.generation) this.models = names;
          return names;
        } catch {
          return null;
        }
      },
      (next) => {
        if (generation !== this.generation) return;
        this.statusValue = next;
        if (next.state !== "connected") this.models = [];
        if (next.state === "connected" && next.port && !announced) {
          announced = true;
          this.wasConnected = true;
          this.hooks.onConnected(sshEndpoint(next.port), this.name!);
        }
        if (next.state === "failed" || next.state === "offline") {
          announced = false;
        }
      },
      undefined,
      {
        label: this.name,
        identityFile: env.AKHO_SSH_IDENTITY_FILE || undefined,
        knownHostsFile: env.AKHO_SSH_KNOWN_HOSTS_FILE || undefined,
      },
    );
    const deadline = Date.now() + 65000;
    while (
      generation === this.generation &&
      this.statusValue.state === "connecting" &&
      !this.statusValue.authRequired &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return this.status();
  }

  async disconnect(notify = true): Promise<SshMachineStatus> {
    this.generation += 1;
    const watcher = this.watcher;
    this.watcher = undefined;
    if (watcher) await watcher.stop().catch(() => undefined);
    const wasActive = this.wasConnected;
    this.wasConnected = false;
    this.connection = undefined;
    this.models = [];
    this.statusValue = {
      state: "disconnected",
      detail: "SSH disconnected. No models are published for this machine.",
    };
    if (notify && wasActive) this.hooks.onDisconnected(this.name);
    return this.status();
  }
}
