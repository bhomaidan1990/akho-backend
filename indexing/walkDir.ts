import ignore, { Ignore } from "ignore";

import type { FileType, IDE } from "..";

import { joinPathsToUri } from "../internal/util/uri";
import { getGlobalContinueIgArray } from "./continueignore";
import { defaultIgnoreFileAndDir, gitIgArrayFromFile } from "./ignore";

export interface WalkerOptions {
  include?: "dirs" | "files" | "both";
  returnRelativeUrisPaths?: boolean;
  source?: string;
  overrideDefaultIgnores?: Ignore;
  recursive?: boolean;
  signal?: AbortSignal;
  /** Optional root-relative allowlist of files and/or directory prefixes. */
  includePaths?: string[];
}

type Entry = [string, FileType];

const LIST_DIR_CACHE_TIME = 30_000; // 30 seconds
const IGNORE_FILE_CACHE_TIME = 30_000; // 30 seconds

// helper struct used for the DFS walk
type WalkableEntry = {
  name: string;
  relativeUriPath: string;
  uri: string;
  type: FileType;
  entry: Entry;
};

// helper struct used for the DFS walk
type WalkContext = {
  walkableEntry: WalkableEntry;
  ignoreContexts: IgnoreContext[];
};

type IgnoreContext = {
  ignore: Ignore;
  dirname: string;
};

class WalkDirCache {
  dirListCache: Map<
    string,
    {
      time: number;
      entries: Promise<[string, FileType][]>;
    }
  > = new Map();
  dirIgnoreCache: Map<
    string,
    {
      time: number;
      ignore: Promise<Ignore>;
    }
  > = new Map();
  // The super safe approach for now
  invalidate() {
    this.dirListCache.clear();
    this.dirIgnoreCache.clear();
  }
  // invalidateIgnore(uri: string) {
  //   this.dirIgnoreCache.delete(uri);
  // }
  // invalidateParent(uri: string) {
  //   const splitUri = fileUri.split("/");
  //   splitUri.pop();
  //   const parent = splitUri.join("/");
  //   this.dirListCache.delete(uri);
  // }
}
export const walkDirCache = new WalkDirCache(); // TODO - singleton approach better?

function normalizeAllowedPaths(paths: string[] | undefined): string[] | undefined {
  if (paths === undefined) return undefined;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 100) {
    throw new Error("includePaths must contain between 1 and 100 safe root-relative paths");
  }
  const normalized = paths.map((value) => {
    if (typeof value !== "string") {
      throw new Error("includePaths entries must be strings");
    }
    const candidate = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      !candidate ||
      candidate.startsWith("/") ||
      /^[A-Za-z]:/.test(candidate) ||
      /[\u0000-\u001f\u007f]/.test(candidate) ||
      candidate.split("/").some(
        (part) => !part || part === "." || part === "..",
      )
    ) {
      throw new Error("includePaths entries must be safe root-relative paths");
    }
    return candidate;
  });
  return [...new Set(normalized)];
}

function isIncludedPath(relativePath: string, includePaths: string[]): boolean {
  return includePaths.some(
    (allowed) =>
      relativePath === allowed || relativePath.startsWith(allowed + "/"),
  );
}

function isAncestorOfAllowedPath(
  relativePath: string,
  includePaths: string[],
): boolean {
  return includePaths.some((allowed) =>
    allowed.startsWith(relativePath + "/"),
  );
}

class DFSWalker {
  constructor(
    private readonly uri: string,
    private readonly ide: IDE,
    private readonly options: WalkerOptions,
  ) {}

  // walk is a depth-first search implementation
  public async *walk(): AsyncGenerator<string> {
    const includePaths = normalizeAllowedPaths(this.options.includePaths);
    const start = Date.now();
    let ignoreFileTime = 0;
    let ignoreTime = 0;
    let listDirTime = 0;
    let dirs = 0;
    let listDirCacheHits = 0;
    let ignoreCacheHits = 0;

    let section = Date.now();
    const defaultAndGlobalIgnores = ignore()
      .add(this.options.overrideDefaultIgnores ?? defaultIgnoreFileAndDir)
      .add(getGlobalContinueIgArray());
    const ignoreCache = this.options.overrideDefaultIgnores
      ? undefined
      : walkDirCache.dirIgnoreCache;
    ignoreFileTime += Date.now() - section;

    const rootContext: WalkContext = {
      walkableEntry: {
        name: "",
        relativeUriPath: "",
        uri: this.uri,
        type: 2 as FileType.Directory,
        entry: ["", 2 as FileType.Directory],
      },
      ignoreContexts: [],
    };
    const stack = [rootContext];

    for (let cur = stack.pop(); cur; cur = stack.pop()) {
      const currentRelativePath = cur.walkableEntry.relativeUriPath;
      if (
        includePaths &&
        currentRelativePath &&
        !isIncludedPath(currentRelativePath, includePaths) &&
        !isAncestorOfAllowedPath(currentRelativePath, includePaths)
      ) {
        continue;
      }
      if (this.options.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      // Previous no caching approach:
      // const entries = await this.ide.listDir(cur.walkableEntry.uri);
      // const newIgnore = await getIgnoreContext(
      //   cur.walkableEntry.uri,
      //   entries,
      //   this.ide,
      //   defaultAndGlobalIgnores,
      // );

      // Only directories will be added to the stack
      dirs++;

      section = Date.now();
      let entries: [string, FileType][] = [];
      const cachedListdir = walkDirCache.dirListCache.get(
        cur.walkableEntry.uri,
      );
      if (
        cachedListdir &&
        cachedListdir.time > Date.now() - LIST_DIR_CACHE_TIME
      ) {
        entries = await cachedListdir.entries;
        listDirCacheHits++;
      } else {
        const promise = this.ide.listDir(cur.walkableEntry.uri);
        walkDirCache.dirListCache.set(cur.walkableEntry.uri, {
          time: Date.now(),
          entries: promise,
        });
        entries = await promise;
      }
      listDirTime += Date.now() - section;

      section = Date.now();
      let newIgnore: Ignore;
      const cachedIgnore = ignoreCache?.get(cur.walkableEntry.uri);
      if (
        cachedIgnore &&
        cachedIgnore.time > Date.now() - IGNORE_FILE_CACHE_TIME
      ) {
        newIgnore = await cachedIgnore.ignore;
        ignoreCacheHits++;
      } else {
        const ignorePromise = getIgnoreContext(
          cur.walkableEntry.uri,
          entries,
          this.ide,
          defaultAndGlobalIgnores,
        );
        ignoreCache?.set(cur.walkableEntry.uri, {
          time: Date.now(),
          ignore: ignorePromise,
        });
        newIgnore = await ignorePromise;
      }

      const ignoreContexts = [
        ...cur.ignoreContexts,
        {
          ignore: newIgnore,
          dirname: cur.walkableEntry.relativeUriPath,
        },
      ];
      ignoreFileTime += Date.now() - section;

      for (const entry of entries) {
        if (this.entryIsSymlink(entry)) {
          // If called from the root, a symlink either links to a real file in this repository,
          // and therefore will be walked OR it links to something outside of the repository and
          // we do not want to index it
          continue;
        }
        const walkableEntry = {
          name: entry[0],
          relativeUriPath: `${cur.walkableEntry.relativeUriPath}${cur.walkableEntry.relativeUriPath ? "/" : ""}${entry[0]}`,
          uri: joinPathsToUri(cur.walkableEntry.uri, entry[0]),
          type: entry[1],
          entry: entry,
        };

        let relPath = walkableEntry.relativeUriPath;
        const isDirectory = this.entryIsDirectory(entry);
        if (isDirectory) {
          relPath = `${relPath}/`;
        } else if (this.options.include === "dirs") {
          continue;
        }
        if (includePaths) {
          const included = isIncludedPath(
            walkableEntry.relativeUriPath,
            includePaths,
          );
          const ancestor = isDirectory && isAncestorOfAllowedPath(
            walkableEntry.relativeUriPath,
            includePaths,
          );
          if (!included && !ancestor) continue;
        }
        let shouldIgnore = false;
        for (const ig of ignoreContexts) {
          if (shouldIgnore) {
            continue;
          }
          // remove the directory name and path separator from the match path, unless this an ignore file
          // in the root directory
          const prefixLength =
            ig.dirname.length === 0 ? 0 : ig.dirname.length + 1;
          // The ignore library expects a path relative to the ignore file location
          const matchPath = relPath.substring(prefixLength);
          section = Date.now();
          if (ig.ignore.ignores(matchPath)) {
            shouldIgnore = true;
          }
          ignoreTime += Date.now() - section;
        }
        if (shouldIgnore) {
          continue;
        }

        if (this.entryIsDirectory(entry)) {
          if (this.options.recursive) {
            stack.push({
              walkableEntry,
              ignoreContexts,
            });
          }
          if (this.options.include !== "files") {
            // if yielding dirs or both, walker includes relative paths
            const trailingSlash = this.options.include === "dirs" ? "" : "/";
            if (this.options.returnRelativeUrisPaths) {
              yield walkableEntry.relativeUriPath + trailingSlash;
            } else {
              yield walkableEntry.uri + trailingSlash;
            }
          }
        } else if (this.options.include !== "dirs") {
          if (this.options.returnRelativeUrisPaths) {
            yield walkableEntry.relativeUriPath;
          } else {
            yield walkableEntry.uri;
          }
        }
      }
    }
    // console.log(
    //   `Walk Dir Result:\nSource: ${this.options.source ?? "unknown"}\nDir: ${this.uri}\nDuration: ${Date.now() - start}ms:\n\tList dir: ${listDirTime}ms (${listDirCacheHits}/${dirs} cache hits)\n\tIgnore files: ${ignoreFileTime}ms (${ignoreCacheHits}/${dirs} cache hits)\n\tIgnoring: ${ignoreTime}ms`,
    // );
  }

  private entryIsDirectory(entry: Entry) {
    return entry[1] === (2 as FileType.Directory);
  }

  private entryIsSymlink(entry: Entry) {
    return entry[1] === (64 as FileType.SymbolicLink);
  }
}

const defaultOptions: WalkerOptions = {
  include: "files",
  returnRelativeUrisPaths: false,
  recursive: true,
};

export async function* walkDirAsync(
  path: string,
  ide: IDE,
  _optionOverrides?: WalkerOptions,
): AsyncGenerator<string> {
  const options = { ...defaultOptions, ..._optionOverrides };
  yield* new DFSWalker(path, ide, options).walk();
}

export async function walkDir(
  uri: string,
  ide: IDE,
  _optionOverrides?: WalkerOptions,
): Promise<string[]> {
  let urisOrRelativePaths: string[] = [];
  for await (const p of walkDirAsync(uri, ide, _optionOverrides)) {
    urisOrRelativePaths.push(p);
  }
  return urisOrRelativePaths;
}

export async function walkDirs(
  ide: IDE,
  _optionOverrides?: WalkerOptions,
  dirs?: string[], // Can pass dirs to prevent duplicate calls
): Promise<string[]> {
  const workspaceDirs = dirs ?? (await ide.getWorkspaceDirs());
  const results = await Promise.all(
    workspaceDirs.map((dir) => walkDir(dir, ide, _optionOverrides)),
  );
  return results.flat();
}

export async function getIgnoreContext(
  currentDir: string,
  currentDirEntries: Entry[],
  ide: IDE,
  defaultAndGlobalIgnores: Ignore,
) {
  const dirFiles = currentDirEntries
    .filter(([_, entryType]) => entryType === (1 as FileType.File))
    .map(([name, _]) => name);

  // Find ignore files and get ignore arrays from their contexts
  // These are done separately so that .continueignore can override .gitignore
  const gitIgnoreFile = dirFiles.find((name) => name === ".gitignore");
  const continueIgnoreFile = dirFiles.find(
    (name) => name === ".continueignore",
  );

  const getGitIgnorePatterns = async () => {
    if (gitIgnoreFile) {
      const contents = await ide.readFile(`${currentDir}/.gitignore`);
      return gitIgArrayFromFile(contents);
    }
    return [];
  };
  const getContinueIgnorePatterns = async () => {
    if (continueIgnoreFile) {
      const contents = await ide.readFile(`${currentDir}/.continueignore`);
      return gitIgArrayFromFile(contents);
    }
    return [];
  };

  const ignoreArrays = await Promise.all([
    getGitIgnorePatterns(),
    getContinueIgnorePatterns(),
  ]);

  if (ignoreArrays[0].length === 0 && ignoreArrays[1].length === 0) {
    return defaultAndGlobalIgnores;
  }

  // Note precedence here!
  const ignoreContext = ignore()
    .add(ignoreArrays[0]) // gitignore
    .add(defaultAndGlobalIgnores) // default file/folder ignores followed by global .continueignore - this is combined for speed
    .add(ignoreArrays[1]); // local .continueignore

  return ignoreContext;
}
