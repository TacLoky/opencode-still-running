import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStage } from "./stage.js";

test("staging requires a fresh leaf outside live packages, including aliased parents", async () => {
  const root = await mkdtemp(join(tmpdir(), "stage-"));
  const live = join(root, "packages"), alias = join(root, "alias");
  try {
    await mkdir(join(live, "opencode"), { recursive: true });
    await symlink(live, alias, process.platform === "win32" ? "junction" : "dir");
    const out = await createStage(join(root, "fresh"), live);
    await writeFile(join(out, "keep"), "sentinel");
    for (const path of [out, live, alias, join(live, "new"), join(alias, "opencode", "dist")])
      await expect(createStage(path, live)).rejects.toThrow();
    expect(await readdir(out)).toEqual(["keep"]);
    expect(await readdir(join(live, "opencode"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
