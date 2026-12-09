import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import type { Range } from "../diff/words";
import { escapeHtml } from "./html";

// Static import paths so the bundler embeds only these grammars (Shiki's
// bundledLanguagesInfo would pull every language into the binary).
export const LANGUAGE_MODULES = {
  docker: () => import("shiki/langs/docker.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  dotenv: () => import("shiki/langs/dotenv.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
};

let highlighter: Promise<HighlighterCore> | undefined;
const loadedLangs = new Map<string, Promise<boolean>>();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighter) {
    highlighter = createHighlighterCore({
      themes: [
        import("shiki/themes/github-light.mjs"),
        import("shiki/themes/github-dark.mjs"),
      ],
      langs: [],
      engine: createOnigurumaEngine(import("shiki/wasm")),
    }).catch((err) => {
      highlighter = undefined;
      loadedLangs.clear();
      throw err;
    });
  }
  return highlighter;
}

function ensureLanguage(hl: HighlighterCore, lang: string): Promise<boolean> {
  const cached = loadedLangs.get(lang);
  if (cached) return cached;
  if (!Object.hasOwn(LANGUAGE_MODULES, lang)) return Promise.resolve(false);
  const load = LANGUAGE_MODULES[lang as keyof typeof LANGUAGE_MODULES];
  const promise = (async () => {
    try {
      await hl.loadLanguage(load());
      return true;
    } catch (err) {
      loadedLangs.delete(lang);
      throw err;
    }
  })();
  loadedLangs.set(lang, promise);
  return promise;
}

/** Splits text into lines; a final newline does not start an extra line. */
export function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Returns one HTML string per line, colored for both light and dark themes.
 * `marks` wraps ranges of each line in <span class="diff-word"> (changed words).
 */
export async function highlightLines(
  lines: string[],
  lang: string,
  marks: (Range[] | undefined)[] = [],
): Promise<string[]> {
  const plain = () => lines.map((line, i) => mark(line, marks[i]));
  if (lang === "text" || !Object.hasOwn(LANGUAGE_MODULES, lang)) return plain();
  const hl = await getHighlighter();
  if (!(await ensureLanguage(hl, lang))) return plain();
  const { tokens } = hl.codeToTokens(lines.join("\n"), {
    lang,
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: "light-dark()",
  });
  return lines.map((_, i) => {
    let offset = 0;
    return (tokens[i] ?? [])
      .map((token) => {
        const style = Object.entries(token.htmlStyle ?? {})
          .map(([key, value]) => `${key}:${value}`)
          .join(";");
        const html = mark(token.content, marks[i], offset);
        offset += token.content.length;
        return `<span style="${escapeHtml(style)}">${html}</span>`;
      })
      .join("");
  });
}

/** Escapes text that starts at `offset` in its line, wrapping the marked ranges. */
function mark(text: string, ranges: Range[] = [], offset = 0): string {
  let html = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    const from = Math.max(start - offset, pos);
    const to = Math.min(end - offset, text.length);
    if (to <= from) continue;
    html += `${escapeHtml(text.slice(pos, from))}<span class="diff-word">${escapeHtml(text.slice(from, to))}</span>`;
    pos = to;
  }
  return html + escapeHtml(text.slice(pos));
}
