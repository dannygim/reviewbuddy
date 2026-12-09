import type { Database } from "bun:sqlite";
import type { Comment, Thread } from "../shared/api";
import { reanchor } from "./reanchor";
import { ulid } from "./ulid";

export class ReviewError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export type CommentInput = { author: string; clientId: string; body: string };

export type ThreadInput = CommentInput & {
  path: string;
  startLine: number;
  endLine: number;
  anchorText: string;
  fileSha: string;
  originView: Thread["originView"];
  ignored?: boolean;
};

type ThreadRow = {
  id: string;
  file_path: string;
  start_line: number;
  end_line: number;
  anchor_text: string;
  origin_view: Thread["originView"];
  status: Thread["status"];
  outdated: number;
  ignored: number;
  created_by: string;
  created_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  exported_at: string | null;
};

type CommentRow = {
  id: string;
  thread_id: string;
  author: string;
  client_id: string;
  body: string;
  created_at: string;
  updated_at: string | null;
};

const toComment = (row: CommentRow): Comment => ({
  id: row.id,
  threadId: row.thread_id,
  author: row.author,
  clientId: row.client_id,
  body: row.body,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class ReviewStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private timestamp(): string {
    return this.now().toISOString();
  }

  hasThreads(path: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM threads WHERE file_path = $path LIMIT 1")
        .get({ path }) !== null
    );
  }

  listThreads(path?: string): Thread[] {
    const rows = (
      path === undefined
        ? this.db
            .query("SELECT * FROM threads ORDER BY file_path, start_line, id")
            .all()
        : this.db
            .query(
              "SELECT * FROM threads WHERE file_path = $path ORDER BY start_line, id",
            )
            .all({ path })
    ) as ThreadRow[];
    if (rows.length === 0) return [];
    const commentRows = (
      path === undefined
        ? this.db.query("SELECT * FROM comments ORDER BY id").all()
        : this.db
            .query(
              `SELECT c.* FROM comments c
               JOIN threads t ON t.id = c.thread_id
               WHERE t.file_path = $path
               ORDER BY c.id`,
            )
            .all({ path })
    ) as CommentRow[];
    const comments = new Map<string, Comment[]>();
    for (const row of commentRows) {
      const list = comments.get(row.thread_id) ?? [];
      list.push(toComment(row));
      comments.set(row.thread_id, list);
    }
    return rows.map((row) => this.toThread(row, comments.get(row.id) ?? []));
  }

  getThread(id: string): Thread {
    const row = this.db
      .query("SELECT * FROM threads WHERE id = $id")
      .get({ id }) as ThreadRow | null;
    if (!row) throw new ReviewError(404, "Thread not found");
    const comments = this.db
      .query("SELECT * FROM comments WHERE thread_id = $id ORDER BY id")
      .all({ id }) as CommentRow[];
    return this.toThread(row, comments.map(toComment));
  }

  /** The thread a comment belongs to. */
  getCommentThread(commentId: string): Thread {
    const row = this.db
      .query("SELECT thread_id FROM comments WHERE id = $id")
      .get({ id: commentId }) as { thread_id: string } | null;
    if (!row) throw new ReviewError(404, "Comment not found");
    return this.getThread(row.thread_id);
  }

  createThread(input: ThreadInput): Thread {
    const id = ulid();
    const now = this.timestamp();
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO threads (id, file_path, start_line, end_line, anchor_text, file_sha, origin_view, ignored, created_by, created_at)
           VALUES ($id, $path, $start, $end, $anchor, $sha, $view, $ignored, $author, $now)`,
        )
        .run({
          id,
          path: input.path,
          start: input.startLine,
          end: input.endLine,
          anchor: input.anchorText,
          sha: input.fileSha,
          view: input.originView,
          ignored: input.ignored ? 1 : 0,
          author: input.author,
          now,
        });
      this.insertComment(id, input, now);
    })();
    return this.getThread(id);
  }

  addComment(threadId: string, input: CommentInput): Thread {
    this.getThread(threadId);
    this.insertComment(threadId, input, this.timestamp());
    return this.getThread(threadId);
  }

  editComment(id: string, clientId: string, body: string): Thread {
    const comment = this.ownComment(id, clientId);
    this.db
      .query(
        "UPDATE comments SET body = $body, updated_at = $now WHERE id = $id",
      )
      .run({ id, body, now: this.timestamp() });
    return this.getThread(comment.thread_id);
  }

  /**
   * Deletes a reply, or the whole thread when deleting its first comment.
   * A first comment with replies cannot be deleted.
   */
  deleteComment(
    id: string,
    clientId: string,
  ): { thread: Thread } | { deletedThreadId: string } {
    const comment = this.ownComment(id, clientId);
    const threadId = comment.thread_id;
    const ids = (
      this.db
        .query(
          "SELECT id FROM comments WHERE thread_id = $threadId ORDER BY id",
        )
        .all({ threadId }) as { id: string }[]
    ).map((row) => row.id);
    if (ids[0] !== id) {
      this.db.query("DELETE FROM comments WHERE id = $id").run({ id });
      return { thread: this.getThread(threadId) };
    }
    if (ids.length > 1) {
      throw new ReviewError(409, "A comment with replies cannot be deleted");
    }
    this.db.query("DELETE FROM threads WHERE id = $threadId").run({ threadId });
    return { deletedThreadId: threadId };
  }

  /**
   * Re-finds the file's threads in its new lines (null: the file is gone).
   * Returns the threads whose range or outdated flag changed.
   */
  reanchorFile(path: string, lines: string[] | null): Thread[] {
    const updates: {
      id: string;
      startLine: number;
      endLine: number;
      outdated: boolean;
      thread: Thread;
    }[] = [];
    for (const thread of this.listThreads(path)) {
      const next = reanchor(thread, lines);
      if (
        next.startLine === thread.startLine &&
        next.endLine === thread.endLine &&
        next.outdated === thread.outdated
      )
        continue;
      updates.push({ id: thread.id, ...next, thread });
    }
    if (updates.length === 0) return [];
    this.db.transaction(() => {
      const stmt = this.db.query(
        "UPDATE threads SET start_line = $start, end_line = $end, outdated = $outdated WHERE id = $id",
      );
      for (const u of updates) {
        stmt.run({
          id: u.id,
          start: u.startLine,
          end: u.endLine,
          outdated: u.outdated ? 1 : 0,
        });
      }
    })();
    return updates.map((u) => ({
      ...u.thread,
      startLine: u.startLine,
      endLine: u.endLine,
      outdated: u.outdated,
    }));
  }

  /** Records that the threads were copied as a prompt (the "Sent" badge). */
  markExported(ids: string[], options?: { resolveBy?: string }): Thread[] {
    const unique = [...new Set(ids)];
    const now = this.timestamp();
    this.db.transaction(() => {
      const mark = this.db.query(
        "UPDATE threads SET exported_at = $now WHERE id = $id",
      );
      const resolve =
        options?.resolveBy !== undefined
          ? this.db.query(
              "UPDATE threads SET status = 'resolved', resolved_by = $by, resolved_at = $now WHERE id = $id AND status = 'open'",
            )
          : null;
      for (const id of unique) {
        if (mark.run({ id, now }).changes === 0) {
          throw new ReviewError(404, "Thread not found");
        }
        resolve?.run({ id, by: options!.resolveBy!, now });
      }
    })();
    return unique.map((id) => this.getThread(id));
  }

  resolve(id: string, by: string): Thread {
    this.getThread(id);
    this.db
      .query(
        "UPDATE threads SET status = 'resolved', resolved_by = $by, resolved_at = $now WHERE id = $id",
      )
      .run({ id, by, now: this.timestamp() });
    return this.getThread(id);
  }

  reopen(id: string): Thread {
    this.getThread(id);
    this.db
      .query(
        "UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = $id",
      )
      .run({ id });
    return this.getThread(id);
  }

  private insertComment(threadId: string, input: CommentInput, now: string) {
    this.db
      .query(
        `INSERT INTO comments (id, thread_id, author, client_id, body, created_at)
         VALUES ($id, $threadId, $author, $clientId, $body, $now)`,
      )
      .run({
        id: ulid(),
        threadId,
        author: input.author,
        clientId: input.clientId,
        body: input.body,
        now,
      });
  }

  private ownComment(id: string, clientId: string): CommentRow {
    const row = this.db
      .query("SELECT * FROM comments WHERE id = $id")
      .get({ id }) as CommentRow | null;
    if (!row) throw new ReviewError(404, "Comment not found");
    if (row.client_id !== clientId) {
      throw new ReviewError(403, "Only the author can change this comment");
    }
    return row;
  }

  private toThread(row: ThreadRow, comments: Comment[]): Thread {
    return {
      id: row.id,
      path: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      anchorText: row.anchor_text,
      originView: row.origin_view,
      status: row.status,
      outdated: row.outdated === 1,
      ignored: row.ignored === 1,
      createdBy: row.created_by,
      createdAt: row.created_at,
      resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at,
      exportedAt: row.exported_at,
      comments,
    };
  }
}
