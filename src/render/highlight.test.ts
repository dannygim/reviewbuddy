import { describe, expect, test } from "bun:test";
import { highlightLines, splitLines } from "./highlight";

describe("splitLines", () => {
  test("does not count a final newline as an extra line", () => {
    expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\nb")).toEqual(["a", "b"]);
  });

  test("normalizes CRLF", () => {
    expect(splitLines("a\r\nb\r\n")).toEqual(["a", "b"]);
  });

  test("keeps blank lines and an empty file as one line", () => {
    expect(splitLines("a\n\nb")).toEqual(["a", "", "b"]);
    expect(splitLines("")).toEqual([""]);
  });
});

describe("highlightLines", () => {
  test("returns one HTML string per line with dual-theme colors", async () => {
    const html = await highlightLines(
      ["const a = 1;", "", "// <b>"],
      "typescript",
    );
    expect(html).toHaveLength(3);
    expect(html[0]).toContain(
      '<span style="color:light-dark(#D73A49, #F97583);--shiki-light:#D73A49;--shiki-dark:#F97583">const</span>',
    );
    expect(html[1]).toBe("");
    expect(html[2]).toContain("// &lt;b&gt;");
    expect(html[2]).not.toContain("<b>");
  });

  test("escapes plain text for unknown languages", async () => {
    expect(await highlightLines(["<a href='x'>&</a>"], "text")).toEqual([
      "&lt;a href=&#39;x&#39;&gt;&amp;&lt;/a&gt;",
    ]);
    expect(
      await highlightLines(["<script>x</script>"], "unknown-lang", [[[8, 9]]]),
    ).toEqual([
      '&lt;script&gt;<span class="diff-word">x</span>&lt;/script&gt;',
    ]);
  });

  test("loads requested languages concurrently and highlights embedded grammars", async () => {
    const [goA, goB, vue, md] = await Promise.all([
      highlightLines(["package main"], "go"),
      highlightLines(["func main() {}"], "go"),
      highlightLines(
        [
          "<template><p>{{ n }}</p></template>",
          "<script>const n = 1;</script>",
        ],
        "vue",
      ),
      highlightLines(["```ts", "const x = 1;", "```"], "markdown"),
    ]);
    expect(goA[0]).toContain("package");
    expect(goB[0]).toContain("func");
    expect(vue).toHaveLength(2);
    expect(vue[1]).toContain("const");
    expect(md).toHaveLength(3);
    expect(md[1]).toContain("const");
  });
});

describe("highlightLines with marks", () => {
  const marked = (html: string) =>
    [...html.matchAll(/<span class="diff-word">([^<]*)<\/span>/g)]
      .map((m) => m[1])
      .join("");

  test("wraps a marked range that spans several tokens", async () => {
    const [html] = await highlightLines(["const a = 1;"], "typescript", [
      [[6, 11]],
    ]);
    expect(marked(html!)).toBe("a = 1");
    expect(html!.replace(/<[^>]*>/g, "")).toBe("const a = 1;");
  });

  test("marks escaped plain text", async () => {
    expect(await highlightLines(["a<b", "c"], "text", [[[1, 2]]])).toEqual([
      'a<span class="diff-word">&lt;</span>b',
      "c",
    ]);
  });
});
