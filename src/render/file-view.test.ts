import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileViewCache, renderFile } from "./file-view";

const dir = mkdtempSync(join(tmpdir(), "reviewbuddy-view-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, content: string | Uint8Array): string {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
}

const options = { maxHighlightBytes: 100 };

describe("renderFile", () => {
  test("highlights code", async () => {
    const view = await renderFile(
      file("a.ts", "const a = 1;\n"),
      "a.ts",
      options,
    );
    expect(view).toMatchObject({
      kind: "code",
      path: "a.ts",
      lang: "typescript",
      lines: ["const a = 1;"],
    });
    if (view.kind !== "code") throw new Error("unreachable");
    expect(view.lineHtml[0]).toContain("--shiki-dark");
    expect(view.mtime).toBeGreaterThan(0);
  });

  test("treats Markdown as its own kind", async () => {
    const view = await renderFile(file("R.md", "# Hi\n"), "R.md", options);
    expect(view).toMatchObject({
      kind: "markdown",
      lang: "markdown",
      lines: ["# Hi"],
    });
    if (view.kind !== "markdown") throw new Error("unreachable");
    expect(view.previewHtml).toContain(
      '<h1 data-src-start="1" data-src-end="1">Hi</h1>',
    );
  });

  test("detects images by extension", async () => {
    const view = await renderFile(
      file("logo.png", new Uint8Array([137, 80, 78, 71])),
      "logo.png",
      options,
    );
    expect(view).toMatchObject({ kind: "image", path: "logo.png" });
  });

  test("detects binary files by a NUL byte", async () => {
    const view = await renderFile(
      file("x.dat", new Uint8Array([65, 0, 66])),
      "x.dat",
      options,
    );
    expect(view).toMatchObject({ kind: "binary", path: "x.dat" });
  });

  test("does not highlight files over the size limit", async () => {
    const atLimit = await renderFile(
      file("ok.ts", "x".repeat(100)),
      "ok.ts",
      options,
    );
    expect(atLimit.kind).toBe("code");
    const over = await renderFile(
      file("big.ts", "<".repeat(101)),
      "big.ts",
      options,
    );
    expect(over).toMatchObject({
      kind: "large",
      lines: ["<".repeat(101)],
      lineHtml: ["&lt;".repeat(101)],
    });
  });

  test("caches by path, mtime and size", async () => {
    const abs = file("c.ts", "let x = 1;\n");
    const first = await renderFile(abs, "c.ts", options);
    expect(await renderFile(abs, "c.ts", options)).toBe(first);
    writeFileSync(abs, "let x = 12;\n");
    const second = await renderFile(abs, "c.ts", options);
    expect(second).not.toBe(first);
    expect(second).toMatchObject({ lines: ["let x = 12;"] });
  });

  test("returns too-large when exceeding maxViewBytes", async () => {
    const view = await renderFile(file("huge.ts", "x".repeat(51)), "huge.ts", {
      maxHighlightBytes: 25,
      maxViewBytes: 50,
    });
    expect(view).toMatchObject({ kind: "too-large", path: "huge.ts" });
  });
});

describe("FileViewCache", () => {
  test("isolates by absPath, maxHighlightBytes, and treeVersion (for Markdown)", async () => {
    const dirA = join(dir, "proj-a");
    const dirB = join(dir, "proj-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const absA = join(dirA, "same.ts");
    const absB = join(dirB, "same.ts");
    writeFileSync(absA, "const a = 1;\n");
    writeFileSync(absB, "const b = 2;\n");
    const cache = new FileViewCache();

    const viewA = await renderFile(absA, "same.ts", {
      maxHighlightBytes: 100,
      cache,
    });
    const viewB = await renderFile(absB, "same.ts", {
      maxHighlightBytes: 100,
      cache,
    });
    expect(viewA).not.toBe(viewB);
    expect(viewB).toMatchObject({ lines: ["const b = 2;"] });

    const largeView = await renderFile(absA, "same.ts", {
      maxHighlightBytes: 5,
      cache,
    });
    expect(largeView.kind).toBe("large");
    // Large views are not retained in cache.
    const largeAgain = await renderFile(absA, "same.ts", {
      maxHighlightBytes: 5,
      cache,
    });
    expect(largeAgain).not.toBe(largeView);

    const mdPath = file("links.md", "[next](next.md)\n");
    let listed = false;
    const mdV0 = await renderFile(mdPath, "links.md", {
      maxHighlightBytes: 100,
      cache,
      treeVersion: 0,
      isListed: (p) => listed && p === "next.md",
    });
    expect(mdV0).toMatchObject({ kind: "markdown" });
    if (mdV0.kind !== "markdown") throw new Error("unreachable");
    expect(mdV0.previewHtml).toContain('href="next.md"');

    // Non-markdown stays cached across treeVersion changes.
    expect(
      await renderFile(absA, "same.ts", {
        maxHighlightBytes: 100,
        cache,
        treeVersion: 1,
      }),
    ).toBe(viewA);

    listed = true;
    const mdV1 = await renderFile(mdPath, "links.md", {
      maxHighlightBytes: 100,
      cache,
      treeVersion: 1,
      isListed: (p) => listed && p === "next.md",
    });
    if (mdV1.kind !== "markdown") throw new Error("unreachable");
    expect(mdV1.previewHtml).toContain('href="#/doc/next.md"');
  });

  test("evicts least recently used entry", async () => {
    const cache = new FileViewCache(2);
    const p1 = file("lru1.ts", "const a = 1;\n");
    const p2 = file("lru2.ts", "const b = 2;\n");
    const p3 = file("lru3.ts", "const c = 3;\n");
    const v1 = await renderFile(p1, "lru1.ts", {
      maxHighlightBytes: 100,
      cache,
    });
    const v2 = await renderFile(p2, "lru2.ts", {
      maxHighlightBytes: 100,
      cache,
    });
    // Touch p1 so p2 becomes least recently used.
    expect(
      await renderFile(p1, "lru1.ts", { maxHighlightBytes: 100, cache }),
    ).toBe(v1);
    await renderFile(p3, "lru3.ts", { maxHighlightBytes: 100, cache });
    expect(
      await renderFile(p1, "lru1.ts", { maxHighlightBytes: 100, cache }),
    ).toBe(v1);
    expect(
      await renderFile(p2, "lru2.ts", { maxHighlightBytes: 100, cache }),
    ).not.toBe(v2);
  });
});
