import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type AccessGate, authCookie, authCookieName } from "./auth";
import { BaseError, type Branch, listBranches } from "./diff/branches";
import { listChanges, readWorkTree, workTreeStat } from "./diff/changes";
import { gitDirsOutside } from "./diff/git";
import { renderDiff } from "./diff/file-diff";
import type { FileIndex } from "./files/file-index";
import { resolveFile } from "./files/resolve";
import { errorResponse, type Handler } from "./http";
import { DEFAULT_PROMPT_OPTIONS, type PromptOptions } from "./prompt/format";
import { Hub, type SocketData } from "./realtime/hub";
import {
  FileViewCache,
  isImagePath,
  MAX_FILE_BYTES,
  renderFile,
} from "./render/file-view";
import { splitLines } from "./render/highlight";
import { type Body, InputError } from "./review/input";
import { reviewRoutes, withIgnored } from "./review/routes";
import { ReviewError, type ReviewStore } from "./review/store";
import { displayRoot } from "./root";
import { isAllowedHost, isAllowedOrigin, isOwnerRequest } from "./security";
import type { SessionMeta } from "./session/session";
import type {
  BranchesResponse,
  ChangesResponse,
  FileDiff,
  Health,
  IgnoredTreeResponse,
  SessionInfo,
  TreeResponse,
} from "./shared/api";
import { VERSION } from "./version";
import { type Change, watchGitDirs, watchRoot } from "./watch/watcher";
import index from "./web/index.html";

export type SessionContext = {
  meta: SessionMeta;
  readOnly: boolean;
  /** Required in X-Reviewbuddy-Token on every write. */
  token: string;
  store: ReviewStore;
  /** Records activity; called after each successful write. */
  touch(): void;
  /** Marks the session ended in session.json. */
  end(): void;
  /** Re-reads session.json, to notice `reviewbuddy session end` from outside. */
  reload(): SessionMeta | null;
};

export type ServerOptions = {
  root: string;
  host: string;
  port: number;
  strictPort: boolean;
  index: FileIndex;
  allowedHosts: string[];
  maxHighlightBytes: number;
  session: SessionContext;
  /** Defaults to an empty preamble and 30 anchor lines. */
  prompt?: PromptOptions;
  /** Default of "Resolve copied threads" in the Review panel. */
  resolveOnCopy?: boolean;
  /** How often to re-read session.json (default 5 s). */
  sessionPollMs?: number;
  /** Watch the root and push file.changed / tree.changed (default false). */
  watch?: boolean;
  /** Requires the PIN before anything else; without it anyone can use the server (tests). */
  access?: AccessGate;
  /**
   * Whether a request comes from the owner. Defaults to isOwnerRequest on the
   * connection; tests replace it to act as participants.
   */
  isOwner?: (req: Request) => boolean;
};

export type AppServer = Bun.Server<SocketData>;

const PORT_ATTEMPTS = 20;
const NEED_PIN = "Enter the PIN shown where reviewbuddy was started.";
const RAW_HEADERS = {
  // A raw SVG opened directly must not run scripts in our origin.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "X-Content-Type-Options": "nosniff",
};

export function startServer(options: ServerOptions): AppServer {
  const attempts = options.strictPort ? 1 : PORT_ATTEMPTS;
  for (let i = 0; ; i++) {
    try {
      return listen(options, options.port + i);
    } catch (error) {
      if (
        i + 1 >= attempts ||
        (error as { code?: string }).code !== "EADDRINUSE"
      )
        throw error;
    }
  }
}

function listen(options: ServerOptions, port: number): AppServer {
  const { root, index: files, session, access } = options;
  const hub = new Hub((path) => !files.has(path));
  const fileCache = new FileViewCache();
  // Open without the PIN (to find a running server), so no root path.
  const health: Health = {
    name: "reviewbuddy",
    version: VERSION,
    sessionId: session.meta.id,
  };
  // The port is known once listening (port 0 picks one).
  const cookieName = (): string => authCookieName(server.port ?? port);

  // Against DNS rebinding (docs/design/セキュリティ.md).
  const allowHost =
    (handler: Handler): Handler =>
    (req) =>
      isAllowedHost(req.headers.get("host"), options.allowedHosts)
        ? handler(req)
        : errorResponse(403, "Host not allowed");

  // Only browsers that entered the PIN (docs/adr/0007-access-pin.md).
  const authorized = (req: Request) =>
    !access || access.isAuthorized(req.headers.get("cookie"), cookieName());

  const guard = (handler: Handler): Handler =>
    allowHost((req) =>
      authorized(req) ? handler(req) : errorResponse(401, NEED_PIN),
    );

  // Against CSRF: the token and the JSON content type both require a
  // same-origin page, since other origins cannot read the token or send them.
  const write = (
    handler: (req: Request, body: Body) => Response | Promise<Response>,
  ): Handler =>
    guard(async (req) => {
      if (req.headers.get("x-reviewbuddy-token") !== session.token) {
        return errorResponse(403, "Missing or invalid token");
      }
      if (!req.headers.get("content-type")?.includes("application/json")) {
        return errorResponse(415, "Expected application/json");
      }
      if (session.readOnly) {
        return errorResponse(409, "This session has ended and is read-only");
      }
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return errorResponse(400, "Invalid JSON");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return errorResponse(400, "Expected a JSON object");
      }
      try {
        const res = await handler(req, body as Body);
        session.touch();
        return res;
      } catch (error) {
        if (error instanceof ReviewError) {
          return errorResponse(error.status, error.message);
        }
        if (error instanceof InputError)
          return errorResponse(400, error.message);
        throw error;
      }
    });

  // The owner (docs/adr/0009-owner-by-connection.md), decided per request.
  const isOwner =
    options.isOwner ??
    ((req: Request) =>
      isOwnerRequest(server.requestIP(req)?.address, req.headers));

  const sessionInfo = (req: Request): SessionInfo => ({
    id: session.meta.id,
    root,
    rootDisplay: displayRoot(root),
    status: session.meta.status,
    readOnly: session.readOnly,
    token: session.token,
    resolveOnCopy: options.resolveOnCopy ?? false,
    prompt: options.prompt ?? DEFAULT_PROMPT_OPTIONS,
    owner: isOwner(req),
  });

  const markEnded = () => {
    session.readOnly = true;
    hub.publish({ type: "session.ended" });
  };

  // Keep threads on their lines when files change (docs/design/データモデル.md).
  // Ignored files are read too, or their threads would look deleted.
  const reanchorPath = (path: string) => {
    if (!session.store.hasThreads(path)) return;
    const abs = resolveFile(root, files, path, { ignored: true });
    let lines: string[] | null = null;
    try {
      if (abs) {
        if (statSync(abs).size > MAX_FILE_BYTES) return;
        lines = splitLines(readFileSync(abs, "utf8"));
      }
    } catch {
      // deleted between the event and now: the threads become outdated
    }
    for (const thread of session.store.reanchorFile(path, lines)) {
      hub.publish({
        type: "thread.updated",
        thread: withIgnored(files, thread),
      });
    }
  };

  // While watching, every browser shares one listing per base until the next change.
  const changes = new Map<string, Promise<ChangesResponse>>();
  const currentChanges = (base: Branch | null) => {
    if (!options.watch) return listChanges(root, files, base);
    const key = base?.ref ?? "";
    let listing = changes.get(key);
    if (!listing) {
      listing = listChanges(root, files, base).catch((error: unknown) => {
        changes.delete(key);
        throw error;
      });
      changes.set(key, listing);
    }
    return listing;
  };

  /**
   * Runs `handler` with the branch in `?base=` (null without one). Only listed
   * names reach git, as full refnames; one with no common ancestor is a 400.
   */
  const comparing =
    (
      handler: (req: Request, base: Branch | null) => Promise<Response>,
    ): Handler =>
    async (req) => {
      const name = new URL(req.url).searchParams.get("base");
      const base = name
        ? (await listBranches(root)).find((b) => b.name === name)
        : null;
      if (base === undefined)
        return errorResponse(404, `No branch named ${name}.`);
      try {
        return await handler(req, base);
      } catch (error) {
        if (error instanceof BaseError)
          return errorResponse(400, error.message);
        throw error;
      }
    };

  let stopped = false;
  type InternalChange = Change & { git?: boolean };
  type QueuedChange = {
    files: Set<string>;
    others: Set<string>;
    tree: boolean;
    git: boolean;
  };
  let processing = false;
  let queued: QueuedChange | null = null;

  const isDotGitPath = (path: string) =>
    path === ".git" || path.startsWith(".git/");

  const processChange = async (change: InternalChange) => {
    const gitChanged =
      Boolean(change.git) ||
      change.others.some(isDotGitPath) ||
      (change.tree && change.others.length === 0);
    const gitignoreChanged = change.files.some(
      (p) => p === ".gitignore" || p.endsWith("/.gitignore"),
    );
    const allOthersExcluded =
      change.others.length > 0 &&
      change.others.every((p) => !isDotGitPath(p) && files.excludes(p));
    const gone = change.files.some((path) => !existsSync(join(root, path)));
    const shouldRefresh =
      gone ||
      gitignoreChanged ||
      gitChanged ||
      (change.tree && !allOthersExcluded);
    const treeChanged = shouldRefresh && (await files.refresh());
    if (treeChanged) {
      hub.publish({ type: "tree.changed" });
    }
    if (change.files.length > 0 || treeChanged || gitChanged) {
      changes.clear();
      hub.publish({ type: "changes.changed" });
    }
    for (const path of change.files) {
      hub.publish({ type: "file.changed", path });
      if (!session.readOnly) reanchorPath(path);
    }
    // Unlisted paths can be many (bun install): only files with threads or
    // open in a browser matter. An ignored file's changes go to the owner only.
    const threaded = new Set(
      change.others.length > 0
        ? session.store.listThreads().map((t) => t.path)
        : [],
    );
    for (const path of change.others) {
      if (!threaded.has(path) && !hub.isViewing(path)) continue;
      if (files.isIgnoredFile(path)) {
        hub.publishToOwner({ type: "file.changed", path });
      }
      if (!session.readOnly && threaded.has(path)) reanchorPath(path);
    }
  };

  const onChange = async (change: InternalChange) => {
    if (stopped) return;
    queued ??= {
      files: new Set(),
      others: new Set(),
      tree: false,
      git: false,
    };
    for (const f of change.files) queued.files.add(f);
    for (const o of change.others) queued.others.add(o);
    if (change.tree) queued.tree = true;
    if (change.git) queued.git = true;
    if (processing) return;
    processing = true;
    try {
      while (queued && !stopped) {
        const batch = queued;
        queued = null;
        await processChange({
          files: [...batch.files],
          others: [...batch.others],
          tree: batch.tree,
          git: batch.git,
        });
      }
    } finally {
      processing = false;
    }
  };

  // Ignored files only for the owner; for others they are unlisted (404).
  const fileFrom = (req: Request) => {
    const path = new URL(req.url).searchParams.get("path") ?? "";
    const ignored = isOwner(req);
    return { path, abs: resolveFile(root, files, path, { ignored }) };
  };

  const server: AppServer = Bun.serve({
    hostname: options.host,
    port,
    // `bun build --compile` implies --production, which inlines NODE_ENV=production.
    development: process.env.NODE_ENV !== "production",
    routes: {
      "/": index,
      "/api/health": allowHost(() => Response.json(health)),
      "/api/login": {
        POST: allowHost(async (req) => {
          if (!access) return errorResponse(404, "Not found");
          if (!req.headers.get("content-type")?.includes("application/json")) {
            return errorResponse(415, "Expected application/json");
          }
          const body = await req.json().catch(() => null);
          const result = access.login((body as { pin?: unknown } | null)?.pin);
          if (!result.ok) return errorResponse(result.status, result.error);
          return new Response(null, {
            status: 204,
            headers: { "Set-Cookie": authCookie(cookieName(), result.token) },
          });
        }),
      },
      "/api/session": guard((req) => Response.json(sessionInfo(req))),
      "/api/session/end": {
        POST: write((req) => {
          if (!isOwner(req)) {
            throw new ReviewError(403, "Only the owner can end the session.");
          }
          session.end();
          markEnded();
          return Response.json(sessionInfo(req));
        }),
      },
      "/api/tree": guard(() =>
        Response.json({ files: files.paths() } satisfies TreeResponse),
      ),
      "/api/tree/ignored": guard(async (req) => {
        if (!isOwner(req)) {
          return errorResponse(403, "Only the owner can see ignored files.");
        }
        const dir = new URL(req.url).searchParams.get("dir");
        const paths =
          dir === null ? await files.listIgnored() : files.listIgnoredDir(dir);
        if (!paths) return errorResponse(404, "Directory not found");
        return Response.json({ paths } satisfies IgnoredTreeResponse);
      }),
      "/api/file": guard(async (req) => {
        const { path, abs } = fileFrom(req);
        if (!abs) return errorResponse(404, "File not found");
        try {
          return Response.json(
            await renderFile(abs, path, {
              maxHighlightBytes: options.maxHighlightBytes,
              isListed: (p) => files.has(p),
              cache: fileCache,
              treeVersion: files.version,
            }),
          );
        } catch (error) {
          if ((error as { code?: string }).code === "ENOENT") {
            return errorResponse(404, "File not found");
          }
          throw error;
        }
      }),
      "/api/branches": guard(async () => {
        const branches = await listBranches(root);
        const names = (remote: boolean) =>
          branches.filter((b) => b.remote === remote).map((b) => b.name);
        return Response.json({
          local: names(false),
          remote: names(true),
        } satisfies BranchesResponse);
      }),
      "/api/changes": guard(
        comparing(async (_req, base) =>
          Response.json(await currentChanges(base)),
        ),
      ),
      "/api/diff": guard(
        comparing(async (req, base) => {
          const path = new URL(req.url).searchParams.get("path") ?? "";
          const change = (await currentChanges(base)).files.find(
            (f) => f.path === path,
          );
          if (!change) return errorResponse(404, "File not found");
          // Only listed files, and a symlink as its target path (never the file it points to).
          const bytes =
            change.status === "deleted"
              ? null
              : readWorkTree(root, files, path);
          if (change.status !== "deleted" && !bytes) {
            const stat = workTreeStat(root, files, path);
            if (stat && stat.size > MAX_FILE_BYTES) {
              return Response.json({
                kind: "too-large",
                path,
              } satisfies FileDiff);
            }
            return errorResponse(404, "File not found");
          }
          return Response.json(
            await renderDiff(root, change, bytes, {
              maxHighlightBytes: options.maxHighlightBytes,
              isListed: (p) => files.has(p),
              base,
            }),
          );
        }),
      ),
      "/api/raw": guard((req) => {
        const { path, abs } = fileFrom(req);
        if (!abs || !isImagePath(path))
          return errorResponse(404, "File not found");
        try {
          if (!statSync(abs).isFile())
            return errorResponse(404, "File not found");
        } catch {
          return errorResponse(404, "File not found");
        }
        return new Response(Bun.file(abs), { headers: RAW_HEADERS });
      }),
      ...reviewRoutes({
        root,
        files,
        store: session.store,
        guard,
        write,
        publish: (event) => hub.publish(event),
        prompt: options.prompt ?? DEFAULT_PROMPT_OPTIONS,
        isOwner,
      }),
    },
    fetch(req, server) {
      if (!isAllowedHost(req.headers.get("host"), options.allowedHosts)) {
        return errorResponse(403, "Host not allowed");
      }
      const url = new URL(req.url);
      if (url.pathname !== "/ws") return errorResponse(404, "Not found");
      if (!authorized(req)) return errorResponse(401, NEED_PIN);
      // Same rules as writes: the token proves the page is ours.
      if (url.searchParams.get("token") !== session.token) {
        return errorResponse(403, "Missing or invalid token");
      }
      if (
        !isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"))
      ) {
        return errorResponse(403, "Origin not allowed");
      }
      const data: SocketData = {
        clientId: null,
        nickname: null,
        path: null,
        owner: isOwner(req),
      };
      if (server.upgrade(req, { data })) {
        session.touch();
        return undefined;
      }
      return errorResponse(400, "Expected a WebSocket upgrade");
    },
    websocket: hub.handlers,
  });
  hub.attach(server);

  const cleanups: (() => void)[] = [];

  // Started only once listening succeeded (listen may be retried on another port).
  // `reviewbuddy session end` only edits session.json; notice it within seconds.
  const poll = setInterval(() => {
    if (session.readOnly) return;
    const latest = session.reload();
    if (latest?.status === "ended") {
      session.meta = latest;
      markEnded();
    }
  }, options.sessionPollMs ?? 5000);
  poll.unref();
  cleanups.push(() => clearInterval(poll));

  if (!session.readOnly) {
    for (const path of new Set(
      session.store.listThreads().map((t) => t.path),
    )) {
      reanchorPath(path);
    }
  }

  if (options.watch) {
    const report = (change: InternalChange) =>
      onChange(change).catch((error) => {
        // A failed refresh must not take the server down; the next change retries.
        console.error("reviewbuddy: watching failed:", error);
      });
    cleanups.push(watchRoot(root, (path) => files.has(path), report));
    // A commit in a linked worktree or below the repository's root changes
    // only Git's directories outside the root.
    gitDirsOutside(root)
      .then((dirs) => {
        if (stopped) return;
        cleanups.push(
          watchGitDirs(dirs, () =>
            report({ files: [], tree: true, others: [], git: true }),
          ),
        );
      })
      .catch((error) => {
        console.error("reviewbuddy: watching Git failed:", error);
      });
  }

  const rawStop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    if (!stopped) {
      stopped = true;
      queued = null;
      for (const fn of cleanups.splice(0)) fn();
    }
    return rawStop(closeActiveConnections);
  };
  return server;
}
