import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileIndex } from "./file-index";
import { resolveFile } from "./resolve";

const base = realpathSync(mkdtempSync(join(tmpdir(), "reviewbuddy-resolve-")));
const root = join(base, "root");
mkdirSync(join(root, "doc"), { recursive: true });
writeFileSync(join(root, "doc/a.md"), "a");
writeFileSync(join(base, "outside.txt"), "secret");
symlinkSync(join(base, "outside.txt"), join(root, "link.txt"));
symlinkSync("doc/a.md", join(root, "inside-link.md"));
const index = await FileIndex.create(root);

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("resolveFile", () => {
  test("resolves a listed file inside the root", () => {
    expect(resolveFile(root, index, "doc/a.md")).toBe(join(root, "doc/a.md"));
  });

  test("follows a symlink that stays inside the root", () => {
    expect(resolveFile(root, index, "inside-link.md")).toBe(
      join(root, "doc/a.md"),
    );
  });

  test("rejects a listed symlink that points outside the root", () => {
    expect(index.has("link.txt")).toBe(true);
    expect(resolveFile(root, index, "link.txt")).toBeNull();
  });

  test.each([["../outside.txt"], ["/etc/passwd"], ["doc/missing.md"], [""]])(
    "rejects %p",
    (path) => {
      expect(resolveFile(root, index, path)).toBeNull();
    },
  );

  test("rejects symlinks to directories or FIFOs inside the root", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "reviewbuddy-r2-")));
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub/file.txt"), "hi");
      expect(Bun.spawnSync(["mkfifo", join(dir, "pipe")]).exitCode).toBe(0);
      symlinkSync("sub", join(dir, "sub-link"));
      symlinkSync("pipe", join(dir, "pipe-link"));
      const idx = await FileIndex.create(dir);
      expect(resolveFile(dir, idx, "sub-link")).toBeNull();
      expect(resolveFile(dir, idx, "pipe-link")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
