import {
  existsSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { workspaceIdForPath } from "../../shared/contracts/workspaceId";

export interface WorkspaceRegistryPort {
  list(): WorkspaceEntry[];
  get(id: string): WorkspaceEntry | undefined;
}

export interface WorkspaceEntry {
  id: string;
  path: string;
  hostPath?: string;
  displayPath: string;
  name: string;
}

export const HOST_WARNING =
  "This stack can read and write the whole mounted host filesystem. Opening a folder makes it writable by the agent wherever your OS user permissions allow, including system folders and SSH keys under your home. Only open folders you trust the agent to modify.";

function isUnder(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== "..");
}

function folderAccessError(error: unknown, hostPath: string): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return new Error(`Folder does not exist: ${hostPath}`);
  if (code === "EACCES" || code === "EPERM")
    return new Error(
      `Permission denied reading folder ${hostPath}. Choose a folder your OS user can read.`,
    );
  if (code === "ENOTDIR")
    return new Error(`Folder is not a directory: ${hostPath}`);
  return error instanceof Error ? error : new Error(String(error));
}

export class WorkspaceRegistry {
  private entries = new Map<string, WorkspaceEntry>();
  private file: string;

  constructor(
    private root: string,
    dataDir: string,
    initial: string[],
    private hostPrefix: string = root,
    private hostWorkspacePath?: string,
    private hostHomePath?: string,
  ) {
    this.file = join(dataDir, "workspaces.json");
    if (existsSync(this.file)) {
      try {
        const saved = JSON.parse(readFileSync(this.file, "utf8"));
        for (const entry of Array.isArray(saved) ? saved : []) {
          try {
            const next = entry?.hostPath
              ? this.entryForPath(entry.hostPath)
              : entry?.path
                ? this.entryForContainer(entry.path)
                : undefined;
            if (next) this.entries = new Map([[next.id, next]]);
          } catch {
            console.error(
              `akho-backend: skipping workspace ${entry?.hostPath ?? entry?.path}`,
            );
          }
        }
      } catch {
        console.error("akho-backend: ignoring unreadable workspaces.json");
      }
    } else {
      for (const path of initial) {
        try {
          const entry = this.entryForContainer(path);
          this.entries = new Map([[entry.id, entry]]);
          break;
        } catch {
          console.error(`akho-backend: skipping workspace ${path}`);
        }
      }
      if (!this.entries.size) {
        try {
          const entry = this.entryForContainer(this.root);
          this.entries = new Map([[entry.id, entry]]);
        } catch {
          console.error("akho-backend: host root is not a directory");
        }
      }
    }
    this.persist();
  }

  rootPath(): string {
    return this.hostPrefix;
  }

  private hostToContainer(hostPath: string): string {
    const target = resolve(hostPath);
    if (!isUnder(this.hostPrefix, target)) {
      throw new Error(
        `folder ${target} is outside the mounted host root ${this.hostPrefix}. Set AKHO_HOST_MOUNT in compose .env to a parent folder (default is the host root /) and restart the stack.`,
      );
    }
    return join(this.root, relative(this.hostPrefix, target));
  }

  private containerToHost(containerPath: string): string | undefined {
    const root = realpathSync(this.root);
    if (!isUnder(root, containerPath)) return undefined;
    const rel = relative(root, containerPath);
    return this.hostPrefix === "/"
      ? rel
        ? join("/", rel)
        : "/"
      : rel
        ? join(this.hostPrefix, rel)
        : this.hostPrefix;
  }

  browse(path = ""): {
    root: string;
    path: string;
    parent: string | null;
    warning: string;
    entries: { name: string; path: string; isDir: boolean }[];
  } {
    const hostPath = !path
      ? this.hostPrefix
      : path.startsWith("/")
        ? resolve(path)
        : resolve(this.hostPrefix, path);
    let canonical: string;
    try {
      canonical = realpathSync(this.hostToContainer(hostPath));
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    if (!isUnder(realpathSync(this.root), canonical)) {
      throw new Error(
        "folder resolves outside the mounted host root (absolute symlink targets are not followed across the mount).",
      );
    }
    try {
      if (!statSync(canonical).isDirectory()) {
        throw new Error(`Folder is not a directory: ${hostPath}`);
      }
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    const shown = this.containerToHost(canonical) ?? hostPath;
    let dirEntries;
    try {
      dirEntries = readdirSync(canonical, { withFileTypes: true });
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
    return {
      root: this.hostPrefix,
      path: shown,
      parent: shown === this.hostPrefix ? null : dirname(shown),
      warning: HOST_WARNING,
      entries: dirEntries
        .map((entry) => {
          let isDir = entry.isDirectory();
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = statSync(join(canonical, entry.name)).isDirectory();
            } catch {
              isDir = false;
            }
          }
          return {
            name: entry.name,
            path:
              shown === "/" ? join("/", entry.name) : join(shown, entry.name),
            isDir,
          };
        })
        .sort(
          (a, b) =>
            Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name),
        ),
    };
  }

  add(path: string): WorkspaceEntry {
    const entry = this.entryForPath(path);
    this.entries = new Map([[entry.id, entry]]);
    this.persist();
    return entry;
  }

  clear() {
    this.entries.clear();
    this.persist();
  }

  private entryForPath(path: string): WorkspaceEntry {
    if (!path.trim()) {
      path =
        this.hostHomePath ??
        (this.hostWorkspacePath
          ? dirname(this.hostWorkspacePath)
          : this.hostPrefix);
    }
    if (path === "/workspace" && existsSync("/workspace")) {
      try {
        realpathSync(this.hostToContainer(path));
      } catch {
        return this.entryForContainer("/workspace");
      }
    }
    const hostPath = path.startsWith("/")
      ? resolve(path)
      : resolve(this.hostPrefix, path);
    try {
      return this.entryForContainer(this.hostToContainer(hostPath), true);
    } catch (error) {
      throw folderAccessError(error, hostPath);
    }
  }

  private entryForContainer(
    path: string,
    mustBeUnderHostRoot = false,
  ): WorkspaceEntry {
    const canonical = realpathSync(resolve(path));
    if (!statSync(canonical).isDirectory()) {
      throw new Error("workspace path is not a directory");
    }
    if (mustBeUnderHostRoot && !isUnder(realpathSync(this.root), canonical)) {
      throw new Error(
        "folder resolves outside the mounted host root (absolute symlink targets are not followed across the mount).",
      );
    }
    const hostPath = this.containerToHost(canonical);
    const displayPath =
      hostPath ??
      (canonical === "/workspace" && this.hostWorkspacePath
        ? this.hostWorkspacePath
        : canonical);
    const entry: WorkspaceEntry = {
      id: workspaceIdForPath(canonical),
      path: canonical,
      ...(hostPath ? { hostPath } : {}),
      displayPath,
      name: displayPath.split(sep).filter(Boolean).pop() ?? displayPath,
    };
    return entry;
  }

  get(id: string): WorkspaceEntry | undefined {
    return this.entries.get(id);
  }

  list(): WorkspaceEntry[] {
    return [...this.entries.values()];
  }

  private persist() {
    writeFileSync(this.file, JSON.stringify(this.list(), null, 2) + "\n");
  }
}
