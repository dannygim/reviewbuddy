import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { FileIndex } from "../../src/files/file-index";
import { type AppServer, startServer } from "../../src/server";
import { gitRepo, testSession, webView, writeFiles } from "../support";

const lines = (n: number, value = (i: number) => String(i)) =>
  Array.from(
    { length: n },
    (_, i) => `const v${i + 1} = ${value(i + 1)};\n`,
  ).join("");

const fileNames = Array.from(
  { length: 25 },
  (_, i) => `file-${String(i + 1).padStart(2, "0")}.ts`,
);

const root = gitRepo(
  Object.fromEntries(fileNames.map((name) => [name, lines(30)])),
);
const modifiedText = lines(30, (i) => (i === 15 ? "150" : String(i)));
writeFiles(
  root,
  Object.fromEntries(fileNames.map((name) => [name, modifiedText])),
);

let server: AppServer;

beforeAll(async () => {
  server = startServer({
    root,
    host: "127.0.0.1",
    port: 0,
    strictPort: true,
    index: await FileIndex.create(root),
    allowedHosts: [],
    maxHighlightBytes: 2_000_000,
    session: testSession(),
    watch: true,
  });
  await Bun.sleep(300); // let the watcher settle
});

afterAll(async () => {
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function waitFor(view: Bun.WebView, expression: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await view.evaluate(expression)) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for: ${expression}`);
}

/** Opens the Changes view as Alice with all 25 cards mounted. */
async function open(view: Bun.WebView) {
  await view.navigate(new URL("/#/changes", server.url).href);
  await view.evaluate(
    `(localStorage.clear(), localStorage.setItem("reviewbuddy.nickname", "Alice"))`,
  );
  await view.evaluate("window.beforeReload = true");
  await view.reload();
  await waitFor(
    view,
    `!window.beforeReload && document.querySelectorAll(".diff-card").length === 25`,
  );
}

test("lazy-loads off-screen diff cards when scrolled into view", async () => {
  await using view = webView({ width: 1280, height: 700 });
  await open(view);

  await waitFor(
    view,
    `!!document.querySelector('[data-diff-path="file-01.ts"] .code.diff')`,
  );
  expect(
    await view.evaluate(
      `!!document.querySelector('[data-diff-path="file-25.ts"] .code.diff')`,
    ),
  ).toBe(false);

  const sidebarItem = '[aria-label="Changed files"] [data-path="file-25.ts"]';
  await view.evaluate(
    `document.querySelector(${JSON.stringify(sidebarItem)}).scrollIntoView({ block: "nearest" })`,
  );
  await view.click(sidebarItem);
  await waitFor(
    view,
    `!!document.querySelector('[data-diff-path="file-25.ts"] tr.diff-add[data-new="15"]')`,
  );
}, 60_000);

test("resets expanded context in DiffView when a file changes on disk", async () => {
  await using view = webView({ width: 1280, height: 900 });
  await open(view);

  const expandAll =
    '[data-diff-path="file-01.ts"] tr.diff-hunk [aria-label="Expand all"]';
  await waitFor(view, `!!document.querySelector(${JSON.stringify(expandAll)})`);
  await view.click(expandAll);
  await waitFor(
    view,
    `!!document.querySelector('[data-diff-path="file-01.ts"] tr[data-new="1"]')`,
  );

  writeFiles(root, {
    "file-01.ts": modifiedText.replace("const v25 = 25;", "const v25 = 250;"),
  });
  await waitFor(
    view,
    `!!document.querySelector('[data-diff-path="file-01.ts"] tr.diff-add[data-new="25"]')`,
  );
  expect(
    await view.evaluate(
      `!document.querySelector('[data-diff-path="file-01.ts"] tr[data-new="1"]')`,
    ),
  ).toBe(true);
}, 60_000);
