import { useCallback, useEffect, useRef, useState } from "react";
import type { BranchesResponse, ChangedFile, FileDiff } from "../shared/api";
import { fetchDiff } from "./api";
import { DiffView } from "./DiffView";
import { CodeIcon, FileIcon } from "./icons";
import { MarkdownPreview } from "./MarkdownPreview";
import { CommentPaneButton } from "./Viewer";

/** Above this many changed lines, a file's diff waits for "Load diff". */
const LARGE = 500;

const STATUS_LABELS: Record<ChangedFile["status"], string | null> = {
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
  modified: null,
};

const size = (f: ChangedFile) => (f.additions ?? 0) + (f.deletions ?? 0);

/**
 * Every change against HEAD or the branch in `base`, one card per file
 * (docs/design/差分表示.md). `reveal` opens a card and scrolls to it (a click
 * in the changes tree). `error` replaces the cards when `base` cannot be
 * compared with.
 */
export function ChangesView({
  base,
  branches,
  onBase,
  error,
  files,
  viewed,
  onViewed,
  reveal,
}: {
  base: string | null;
  branches: BranchesResponse;
  onBase: (base: string | null) => void;
  error: string | null;
  files: ChangedFile[];
  viewed: ReadonlySet<string>;
  onViewed: (path: string, viewed: boolean) => void;
  reveal: { path: string } | null;
}) {
  // Cards the reader opened or closed, until their change changes again; the
  // rest follow Viewed and size.
  const [opened, setOpened] = useState<Map<string, boolean>>(() => new Map());
  const keyOf = (f: ChangedFile) => `${f.path}\0${f.version}`;
  const isOpen = (f: ChangedFile) =>
    opened.get(keyOf(f)) ?? (!viewed.has(f.path) && size(f) <= LARGE);
  const setOpen = (f: ChangedFile, open: boolean) =>
    setOpened((prev) => new Map(prev).set(keyOf(f), open));

  useEffect(() => {
    const file = files.find((f) => f.path === reveal?.path);
    if (!reveal || !file) return;
    setOpen(file, true);
    // After the card has opened.
    requestAnimationFrame(() =>
      document
        .querySelector(`[data-diff-path="${CSS.escape(reveal.path)}"]`)
        ?.scrollIntoView({ block: "start" }),
    );
  }, [reveal]);

  const sectionRef = useRef<HTMLElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const pendingRef = useRef(new Map<Element, () => void>());

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const cb = pendingRef.current.get(entry.target);
          if (!cb) continue;
          pendingRef.current.delete(entry.target);
          io.unobserve(entry.target);
          cb();
        }
      },
      {
        root: sectionRef.current?.closest(".app-main") ?? null,
        rootMargin: "400px 0px",
      },
    );
    observerRef.current = io;
    for (const el of pendingRef.current.keys()) io.observe(el);
    return () => {
      io.disconnect();
      observerRef.current = null;
    };
  }, []);

  const observeCard = useCallback((el: Element, onEnter: () => void) => {
    pendingRef.current.set(el, onEnter);
    observerRef.current?.observe(el);
    return () => {
      pendingRef.current.delete(el);
      observerRef.current?.unobserve(el);
    };
  }, []);

  const additions = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const deletions = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  const listed = [...branches.local, ...branches.remote];
  const group = (label: string, names: string[]) =>
    names.length > 0 && (
      <optgroup label={label}>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </optgroup>
    );
  return (
    <section ref={sectionRef} className="viewer changes">
      <header className="viewer-header">
        <span className="changes-summary">
          <label className="changes-base">
            Compare with
            <select
              value={base ?? ""}
              onChange={(event) => onBase(event.target.value || null)}
            >
              <option value="">HEAD (uncommitted)</option>
              {/* A branch in the URL that is gone stays selected. */}
              {base && !listed.includes(base) && (
                <option value={base}>{base}</option>
              )}
              {group("Local", branches.local)}
              {group("Remote", branches.remote)}
            </select>
          </label>
          <span>
            {files.length} file{files.length === 1 ? "" : "s"} changed{" "}
            <span className="diff-count-add">+{additions}</span>{" "}
            <span className="diff-count-del">−{deletions}</span>
          </span>
        </span>
        <span className="viewer-actions">
          <span className="muted" data-role="viewed-count">
            {files.filter((f) => viewed.has(f.path)).length} / {files.length}{" "}
            viewed
          </span>
          <CommentPaneButton />
        </span>
      </header>
      {error ? (
        <p className="viewer-note">{error}</p>
      ) : (
        files.length === 0 && (
          <p className="viewer-note">
            {base ? `No changes against ${base}.` : "No uncommitted changes."}
          </p>
        )
      )}
      {files.map((file) => (
        <DiffCard
          key={file.path}
          base={base}
          file={file}
          open={isOpen(file)}
          observe={observeCard}
          onOpen={(open) => setOpen(file, open)}
          viewed={viewed.has(file.path)}
          onViewed={(value) => {
            onViewed(file.path, value);
            setOpen(file, !value);
          }}
        />
      ))}
    </section>
  );
}

type State = { diff: FileDiff } | { error: string } | null;

function DiffCard({
  base,
  file,
  open,
  observe,
  onOpen,
  viewed,
  onViewed,
}: {
  base: string | null;
  file: ChangedFile;
  open: boolean;
  observe: (el: Element, onEnter: () => void) => () => void;
  onOpen: (open: boolean) => void;
  viewed: boolean;
  onViewed: (viewed: boolean) => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const [state, setState] = useState<State>(null);
  const [mode, setMode] = useState<"rich" | "source">("rich");
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (!open || near) return;
    const el = cardRef.current;
    if (!el) return;
    return observe(el, () => setNear(true));
  }, [open, near, observe]);

  // Fetched when opened near the viewport, and again when the change changes;
  // the old diff stays until the new one arrives, so the scroll position is kept.
  useEffect(() => {
    if (!open || !near) return;
    let cancelled = false;
    fetchDiff(file.path, base).then(
      (diff) => cancelled || setState({ diff }),
      (error: Error) => cancelled || setState({ error: error.message }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, near, base, file.path, file.version]);

  const diff = state && "diff" in state ? state.diff : null;
  const rich =
    diff?.kind === "text" &&
    diff.richHtml !== null &&
    file.status !== "deleted";
  const label = STATUS_LABELS[file.status];
  return (
    <article ref={cardRef} className="diff-card" data-diff-path={file.path}>
      <header className="diff-card-header">
        <button
          className="diff-card-toggle"
          aria-expanded={open}
          onClick={() => onOpen(!open)}
        >
          <span className="tree-twisty">{open ? "▾" : "▸"}</span>
          <span className="diff-card-path">
            {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          </span>
        </button>
        {label && <span className="label">{label}</span>}
        <Counts file={file} />
        <span className="app-spacer" />
        {rich && open && (
          <span className="viewer-tabs" role="tablist">
            <button
              role="tab"
              aria-label="Source diff"
              aria-selected={mode === "source"}
              onClick={() => setMode("source")}
            >
              <CodeIcon />
            </button>
            <button
              role="tab"
              aria-label="Rich diff"
              aria-selected={mode === "rich"}
              onClick={() => setMode("rich")}
            >
              <FileIcon />
            </button>
          </span>
        )}
        <label className="diff-viewed">
          <input
            type="checkbox"
            checked={viewed}
            onChange={(event) => onViewed(event.target.checked)}
          />
          Viewed
        </label>
      </header>
      {open ? (
        <CardBody file={file} state={state} rich={rich && mode === "rich"} />
      ) : (
        !viewed &&
        size(file) > LARGE && (
          <p className="viewer-note">
            Large diffs are not loaded until asked.{" "}
            <button className="app-review" onClick={() => onOpen(true)}>
              Load diff
            </button>
          </p>
        )
      )}
    </article>
  );
}

export function Counts({ file }: { file: ChangedFile }) {
  if (file.additions === null) return <span className="muted">binary</span>;
  return (
    <span className="diff-counts">
      <span className="diff-count-add">+{file.additions}</span>{" "}
      <span className="diff-count-del">−{file.deletions}</span>
    </span>
  );
}

function CardBody({
  file,
  state,
  rich,
}: {
  file: ChangedFile;
  state: State;
  rich: boolean;
}) {
  if (!state) return <p className="viewer-note">Loading…</p>;
  if ("error" in state) return <p className="viewer-note">{state.error}</p>;
  const { diff } = state;
  if (diff.kind === "binary")
    return <p className="viewer-note">Binary file not shown.</p>;
  if (diff.kind === "too-large")
    return <p className="viewer-note">This file is too large to display.</p>;
  if (rich) return <MarkdownPreview path={file.path} html={diff.richHtml!} />;
  if (diff.changes.length === 0) {
    return <p className="viewer-note">No changes to the content.</p>;
  }
  return (
    <DiffView
      path={file.path}
      diff={diff}
      commentable={file.status !== "deleted"}
    />
  );
}
