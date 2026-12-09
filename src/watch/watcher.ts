import { existsSync, type FSWatcher, watch } from "node:fs";
import { join, sep } from "node:path";

export type Change = {
  /** Listed files that changed (or were deleted). */
  files: string[];
  /** Something unlisted changed (a new file, .git/, ...): re-list the files. */
  tree: boolean;
  /** The unlisted paths that changed, ignored files among them. */
  others: string[];
};

/**
 * Watches the root recursively and reports changes in batches, `debounceMs`
 * after the first event. Returns a function that stops watching.
 */
export function watchRoot(
  root: string,
  isListed: (path: string) => boolean,
  onChange: (change: Change) => void,
  debounceMs = 200,
  onError: (error: Error) => void = (error) =>
    console.error("reviewbuddy: watching failed:", error),
): () => void {
  const files = new Set<string>();
  const others = new Set<string>();
  let tree = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    if (stopped) return;
    const change = { files: [...files], tree, others: [...others] };
    files.clear();
    others.clear();
    tree = false;
    onChange(change);
  };

  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true }, (_event, name) => {
      if (stopped) return;
      const path = name ? String(name).split(sep).join("/") : null;
      if (path && isListed(path)) {
        files.add(path);
      } else {
        tree = true;
        if (path) others.add(path);
      }
      timer ??= setTimeout(flush, debounceMs);
    });
    watcher.on("error", onError);
    // Never keep the process alive just for watching.
    watcher.unref();
  } catch (error) {
    onError(error as Error);
    return () => {};
  }

  return () => {
    stopped = true;
    clearTimeout(timer);
    watcher.close();
  };
}

/**
 * Watches Git's directories outside the root (see gitDirsOutside): each
 * directory for HEAD, the index and packed-refs, and its refs/ for branches.
 * Reports in batches like watchRoot. Returns a function that stops watching.
 */
export function watchGitDirs(
  dirs: string[],
  onChange: () => void,
  debounceMs = 200,
  onError: (error: Error) => void = (error) =>
    console.error("reviewbuddy: watching Git failed:", error),
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (stopped) return;
    timer ??= setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      onChange();
    }, debounceMs);
  };
  const safeWatch = (target: string, recursive = false): FSWatcher[] => {
    try {
      const watcher = recursive
        ? watch(target, { recursive: true }, changed)
        : watch(target, changed);
      watcher.on("error", onError);
      watcher.unref();
      return [watcher];
    } catch (error) {
      onError(error as Error);
      return [];
    }
  };
  const watchers = dirs.flatMap((dir) => {
    const refs = join(dir, "refs");
    return [
      ...safeWatch(dir),
      ...(existsSync(refs) ? safeWatch(refs, true) : []),
    ];
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
