import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openReviewDb } from "./db";
import { ReviewError, ReviewStore } from "./store";

const base = mkdtempSync(join(tmpdir(), "reviewbuddy-review-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let db: Database;
let store: ReviewStore;
let n = 0;
let clock = Date.UTC(2026, 9, 23, 6, 0, 0);

beforeEach(() => {
  db = openReviewDb(join(base, `review${n++}.db`));
  store = new ReviewStore(db, () => new Date((clock += 1000)));
});

const alice = { author: "Alice", clientId: "c-alice" };
const bob = { author: "Bob", clientId: "c-bob" };

function newThread(path = "doc/A.md", startLine = 3, body = "Please fix") {
  return store.createThread({
    path,
    startLine,
    endLine: startLine,
    anchorText: "## Install",
    fileSha: "abc",
    originView: "source",
    body,
    ...alice,
  });
}

function expectError(fn: () => unknown, status: ReviewError["status"]) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewError);
    expect((error as ReviewError).status).toBe(status);
    return;
  }
  throw new Error("expected a ReviewError");
}

describe("openReviewDb", () => {
  test("creates the schema privately with WAL", () => {
    const path = join(base, "fresh.db");
    const fresh = openReviewDb(path);
    expect(fresh.query("PRAGMA user_version").get()).toEqual({
      user_version: 3,
    });
    expect(fresh.query("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "wal",
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    fresh.close();
    // Opening again does not re-run migrations.
    openReviewDb(path).close();
  });

  test("migrates a v1 database to v2 with ignored defaulting to false", () => {
    const path = join(base, "v1.db");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE threads (
        id           TEXT PRIMARY KEY,
        file_path    TEXT NOT NULL,
        start_line   INTEGER NOT NULL,
        end_line     INTEGER NOT NULL,
        anchor_text  TEXT NOT NULL,
        file_sha     TEXT NOT NULL,
        origin_view  TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'open',
        outdated     INTEGER NOT NULL DEFAULT 0,
        created_by   TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        resolved_by  TEXT,
        resolved_at  TEXT,
        exported_at  TEXT
      );
      CREATE TABLE comments (
        id          TEXT PRIMARY KEY,
        thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author      TEXT NOT NULL,
        client_id   TEXT NOT NULL,
        body        TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT
      );
      INSERT INTO threads (id, file_path, start_line, end_line, anchor_text, file_sha, origin_view, created_by, created_at)
      VALUES ('t1', 'a.md', 1, 1, 'hi', 'sha', 'source', 'Alice', '2026-10-23T06:00:00Z');
      INSERT INTO comments (id, thread_id, author, client_id, body, created_at)
      VALUES ('c1', 't1', 'Alice', 'c-alice', 'hello', '2026-10-23T06:00:00Z');
      PRAGMA user_version = 1;
    `);
    legacy.close();

    const migrated = openReviewDb(path);
    expect(migrated.query("PRAGMA user_version").get()).toEqual({
      user_version: 3,
    });
    expect(new ReviewStore(migrated).getThread("t1")).toMatchObject({
      id: "t1",
      ignored: false,
      comments: [{ id: "c1", body: "hello" }],
    });
    migrated.close();
  });
});

describe("ReviewStore", () => {
  test("creates a thread with its first comment", () => {
    const thread = newThread();
    expect(thread).toMatchObject({
      path: "doc/A.md",
      startLine: 3,
      endLine: 3,
      anchorText: "## Install",
      originView: "source",
      status: "open",
      outdated: false,
      createdBy: "Alice",
      resolvedBy: null,
      exportedAt: null,
      ignored: false,
      comments: [
        {
          author: "Alice",
          clientId: "c-alice",
          body: "Please fix",
          updatedAt: null,
        },
      ],
    });
    expect(thread.comments[0]!.threadId).toBe(thread.id);
    expect(store.getThread(thread.id)).toEqual(thread);
  });

  test("persists ignored when creating a thread on an ignored file", () => {
    const thread = store.createThread({
      path: ".env",
      startLine: 1,
      endLine: 1,
      anchorText: "SECRET=1",
      fileSha: "abc",
      originView: "source",
      ignored: true,
      body: "Do not commit",
      ...alice,
    });
    expect(thread.ignored).toBe(true);
    expect(store.getThread(thread.id).ignored).toBe(true);
  });

  test("lists threads by path and line, optionally for one file", () => {
    expect(store.hasThreads("doc/A.md")).toBe(false);
    expect(store.listThreads("doc/none.md")).toEqual([]);
    const b = newThread("doc/B.md", 1);
    const a2 = newThread("doc/A.md", 9);
    const a1 = newThread("doc/A.md", 2);
    store.addComment(b.id, { ...bob, body: "On B" });
    expect(store.hasThreads("doc/A.md")).toBe(true);
    expect(store.listThreads().map((t) => t.id)).toEqual([a1.id, a2.id, b.id]);
    const onlyB = store.listThreads("doc/B.md");
    expect(onlyB.map((t) => t.id)).toEqual([b.id]);
    expect(onlyB[0]!.comments.map((c) => c.body)).toEqual([
      "Please fix",
      "On B",
    ]);
  });

  test("adds replies in order", () => {
    const thread = newThread();
    store.addComment(thread.id, { ...bob, body: "Agreed" });
    const updated = store.addComment(thread.id, { ...alice, body: "Done" });
    expect(updated.comments.map((c) => c.body)).toEqual([
      "Please fix",
      "Agreed",
      "Done",
    ]);
    expectError(() => store.addComment("missing", { ...bob, body: "x" }), 404);
  });

  test("lets only the author edit a comment", () => {
    const thread = newThread();
    const id = thread.comments[0]!.id;
    expectError(() => store.editComment(id, "c-bob", "hijack"), 403);
    const edited = store.editComment(id, "c-alice", "Please fix this");
    expect(edited.comments[0]).toMatchObject({ body: "Please fix this" });
    expect(edited.comments[0]!.updatedAt).not.toBeNull();
    expectError(() => store.editComment("missing", "c-alice", "x"), 404);
  });

  test("deletes replies, and the thread with its first comment when alone", () => {
    const thread = newThread();
    const reply = store.addComment(thread.id, { ...bob, body: "Hm" })
      .comments[1]!;
    const first = thread.comments[0]!.id;

    expectError(() => store.deleteComment(reply.id, "c-alice"), 403);
    expectError(() => store.deleteComment(first, "c-alice"), 409);
    expect(store.deleteComment(reply.id, "c-bob")).toEqual({
      thread: store.getThread(thread.id),
    });
    expect(store.deleteComment(first, "c-alice")).toEqual({
      deletedThreadId: thread.id,
    });
    expectError(() => store.getThread(thread.id), 404);
    expect(db.query("SELECT COUNT(*) AS n FROM comments").get()).toEqual({
      n: 0,
    });
  });

  test("resolves and reopens", () => {
    const thread = newThread();
    const resolved = store.resolve(thread.id, "Bob");
    expect(resolved).toMatchObject({ status: "resolved", resolvedBy: "Bob" });
    expect(resolved.resolvedAt).not.toBeNull();
    expect(store.reopen(thread.id)).toMatchObject({
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
    });
    expectError(() => store.resolve("missing", "Bob"), 404);
  });

  test("markExported deduplicates ids, preserves existing resolvers, and rolls back atomically on missing id", () => {
    const open = newThread("doc/A.md", 1, "first");
    const already = store.resolve(newThread("doc/A.md", 5, "second").id, "Eve");

    expectError(
      () => store.markExported([open.id, "missing"], { resolveBy: "Bob" }),
      404,
    );
    expect(store.getThread(open.id)).toMatchObject({
      exportedAt: null,
      status: "open",
      resolvedBy: null,
    });

    const exported = store.markExported([open.id, open.id, already.id], {
      resolveBy: "Bob",
    });
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatchObject({
      id: open.id,
      status: "resolved",
      resolvedBy: "Bob",
    });
    expect(exported[0]!.exportedAt).not.toBeNull();
    expect(exported[1]).toMatchObject({
      id: already.id,
      status: "resolved",
      resolvedBy: "Eve",
      resolvedAt: already.resolvedAt,
    });
    expect(exported[1]!.exportedAt).not.toBeNull();
  });
});

describe("reanchorFile", () => {
  test("updates moved and outdated threads and returns only those", () => {
    const moved = store.createThread({
      path: "f.md",
      startLine: 2,
      endLine: 2,
      anchorText: "b",
      fileSha: "x",
      originView: "source",
      body: "on b",
      ...alice,
    });
    const gone = store.createThread({
      path: "f.md",
      startLine: 3,
      endLine: 3,
      anchorText: "c",
      fileSha: "x",
      originView: "source",
      body: "on c",
      ...alice,
    });
    const same = store.createThread({
      path: "f.md",
      startLine: 1,
      endLine: 1,
      anchorText: "a",
      fileSha: "x",
      originView: "source",
      body: "on a",
      ...alice,
    });
    const changed = store.reanchorFile("f.md", ["a", "new", "b"]);
    expect(changed.map((t) => t.id).sort()).toEqual([gone.id, moved.id].sort());
    expect(store.getThread(moved.id)).toMatchObject({
      startLine: 3,
      endLine: 3,
      outdated: false,
    });
    expect(store.getThread(gone.id)).toMatchObject({
      startLine: 3,
      outdated: true,
    });
    expect(store.getThread(same.id)).toMatchObject({
      startLine: 1,
      outdated: false,
    });
    expect(store.reanchorFile("f.md", ["a", "new", "b"])).toEqual([]);
  });
});

describe("openReviewDb(:memory:)", () => {
  test("runs migrations and enforces foreign keys without creating a file", () => {
    const literalPath = join(process.cwd(), ":memory:");
    expect(existsSync(literalPath)).toBe(false);
    const mem = openReviewDb(":memory:");
    try {
      expect(existsSync(literalPath)).toBe(false);
      const fk = mem.query("PRAGMA foreign_keys").get() as {
        foreign_keys: number;
      };
      expect(fk.foreign_keys).toBe(1);
      const memStore = new ReviewStore(mem);
      const created = memStore.createThread({
        path: "doc/A.md",
        startLine: 1,
        endLine: 1,
        anchorText: "# A",
        fileSha: "abc",
        originView: "source",
        body: "in memory",
        ...alice,
      });
      expect(memStore.listThreads("doc/A.md")).toHaveLength(1);
      expect(memStore.getThread(created.id)?.comments[0]?.body).toBe(
        "in memory",
      );
      expect(() =>
        mem
          .query(
            `INSERT INTO comments (id, thread_id, author, client_id, body, created_at)
             VALUES ('c1', 'missing-thread', 'Alice', 'c-alice', 'orphan', '2026-01-01T00:00:00Z')`,
          )
          .run(),
      ).toThrow();
    } finally {
      mem.close();
    }
  });
});
