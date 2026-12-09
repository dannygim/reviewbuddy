import { statSync } from "node:fs";
import type { FileView } from "../shared/api";
import { highlightLines, splitLines } from "./highlight";
import { escapeHtml } from "./html";
import { detectLanguage } from "./language";
import { renderMarkdown } from "./markdown";

export type RenderOptions = {
  maxHighlightBytes: number;
  maxViewBytes?: number;
  cache?: FileViewCache;
  treeVersion?: number;
  /** Whether a root-relative path is listed; used to rewrite Markdown links. */
  isListed?: (path: string) => boolean;
};

export const DEFAULT_MAX_HIGHLIGHT_BYTES = 2_000_000;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "avif",
]);
const CACHE_SIZE = 200;

export class FileViewCache {
  private readonly map = new Map<string, FileView>();

  constructor(private readonly maxEntries = CACHE_SIZE) {}

  get(key: string): FileView | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    // Refresh insertion order to keep LRU eviction.
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, view: FileView): void {
    if (view.kind === "large") return;
    this.map.delete(key);
    this.map.set(key, view);
    if (this.map.size > this.maxEntries) {
      this.map.delete(this.map.keys().next().value!);
    }
  }
}

const defaultCache = new FileViewCache();

export function isImagePath(path: string): boolean {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return path.includes(".") && IMAGE_EXTENSIONS.has(ext);
}

export async function renderFile(
  absPath: string,
  path: string,
  options: RenderOptions,
): Promise<FileView> {
  const stat = statSync(absPath);
  const maxViewBytes = options.maxViewBytes ?? MAX_FILE_BYTES;
  const cache = options.cache ?? defaultCache;
  const lang = detectLanguage(path);
  const treeKey = lang === "markdown" ? (options.treeVersion ?? 0) : 0;
  const key = `${absPath}\0${stat.mtimeMs}\0${stat.size}\0${options.maxHighlightBytes}\0${maxViewBytes}\0${treeKey}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const view = await render(absPath, path, stat, lang, maxViewBytes, options);
  cache.set(key, view);
  return view;
}

async function render(
  absPath: string,
  path: string,
  stat: { mtimeMs: number; size: number; isFile(): boolean },
  lang: string,
  maxViewBytes: number,
  options: RenderOptions,
): Promise<FileView> {
  const mtime = stat.mtimeMs;
  if (!stat.isFile()) return { kind: "binary", path, mtime };
  if (isImagePath(path)) return { kind: "image", path, mtime };
  const file = Bun.file(absPath);
  if ((await file.slice(0, 8192).bytes()).includes(0)) {
    return { kind: "binary", path, mtime };
  }
  if (stat.size > maxViewBytes) {
    return { kind: "too-large", path, mtime };
  }
  const text = await file.text();
  const lines = splitLines(text);
  if (stat.size > options.maxHighlightBytes) {
    return {
      kind: "large",
      path,
      mtime,
      lang,
      lines,
      lineHtml: lines.map(escapeHtml),
    };
  }
  const lineHtml = await highlightLines(lines, lang);
  if (lang !== "markdown") {
    return { kind: "code", path, mtime, lang, lines, lineHtml };
  }
  const isListed = options.isListed ?? (() => false);
  const previewHtml = await renderMarkdown(text, { path, isListed });
  return { kind: "markdown", path, mtime, lang, lines, lineHtml, previewHtml };
}
