// Compile from the checkout without updating files loaded by an installed plugin.
import { basename, dirname, resolve, join } from "node:path";
import { mkdir, realpath, stat } from "node:fs/promises";
import { packages } from "./release-packages.js";

// Require an existing parent and create the leaf exclusively. Never reuse a
// directory whose contents (including nested links) we did not create.
export async function createStage(target: string, live = resolve(import.meta.dir, "../packages")) {
  const requested = resolve(target);
  const parent = await realpath(dirname(requested));
  const packagesDir = await realpath(live);
  const id = await stat(packagesDir, { bigint: true });
  for (let dir = parent; ; dir = dirname(dir)) {
    const current = await stat(dir, { bigint: true });
    if (dir === packagesDir || (current.dev === id.dev && current.ino === id.ino && id.ino !== 0n))
      throw new Error("Use separate staging outside packages");
    if (dir === dirname(dir)) break;
  }
  const out = join(parent, basename(requested));
  await mkdir(out);
  return out;
}

if (import.meta.main) {
  const target = process.env.PROCSCOPE_BUILD_ROOT;
  if (!target) throw new Error("Set PROCSCOPE_BUILD_ROOT to a new staging directory");
  await build(await createStage(target));
}

async function build(out: string) {
  const paths: Record<string, string[]> = {};
  const configs: string[] = [];
  for (const name of packages) {
    const dir = resolve("packages", name);
    const dist = join(out, name, "dist");
    const file = join(out, name, "tsconfig.json");
    const deps = (await Bun.file(join(dir, "tsconfig.json")).json()).references ?? [];
    await Bun.write(file, JSON.stringify({
      extends: join(dir, "tsconfig.json"),
      compilerOptions: {
        outDir: dist, tsBuildInfoFile: join(dist, "build.tsbuildinfo"), paths,
        typeRoots: [resolve("node_modules/@types")],
      },
      references: deps.map(({ path }: { path: string }) => ({ path: resolve(out, name, path) })),
    }));
    configs.push(file);
    paths[`@procscope/${name}`] = [join(dist, "index.d.ts")];
  }
  async function run(args: string[], cwd = process.cwd()) {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd, stdout: "inherit", stderr: "inherit",
      env: { ...process.env, PROCSCOPE_GUI_OUTDIR: join(out, "opencode/dist/gui-experimental") },
    });
    if (await child.exited) throw new Error("Staging failed");
  }
  await run([resolve("node_modules/typescript/bin/tsc"), "-b", "--force", ...configs]);
  await run([resolve("node_modules/typescript/bin/tsc"), "-p", "packages/opencode/gui"]);
  await run(["gui/build.ts"], resolve("packages/opencode"));
}
