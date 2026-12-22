import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";
import { zipSync, unzipSync } from "fflate";
import { packages } from "./release-packages.js";

const out = resolve(process.argv[2] ?? "dist/release");
const root = resolve(process.env.PROCSCOPE_BUILD_ROOT ?? "packages");
const dist = join(root, "opencode/dist");
const { version } = await Bun.file("package.json").json();
for (const p of packages) {
  assert.equal((await Bun.file(`packages/${p}/package.json`).json()).version, version);
}
const { name, description, license, type, exports: entries, peerDependencies } =
  await Bun.file("packages/opencode/package.json").json();
assert.equal(name, "opencode-still-running");
if (process.env.GITHUB_REF_TYPE === "tag") assert.equal(process.env.GITHUB_REF_NAME, `v${version}`);
const files: Record<string, Uint8Array> = {};
function add(path: string, text: string) {
  assert(!/workspace:|@procscope\/|file:\/\/\/(?!X:\/Plugins\/)|[a-z]:[\\/]Users[\\/]/i.test(text), path);
  files[`${name}/${path}`] = Buffer.from(text.replace(/\r\n/g, "\n"));
}
add("package.json", JSON.stringify({
  name, version, description, license, type, exports: entries, peerDependencies,
}, null, 2) + "\n");
for (const file of ["LICENSE", "README.md", "README.zh-CN.md", "SECURITY.md", "CONTRIBUTING.md"]) {
  add(file, await readFile(file, "utf8"));
}
for (const entry of ["server", "rpc", "tui"]) {
  const build = await Bun.build({
    entrypoints: [join(dist, `${entry}.js`)],
    target: "bun",
    format: "esm",
    minify: { whitespace: true },
    external: Object.keys(peerDependencies),
    plugins: [{
      name: "workspace-dist",
      setup(builder) {
        builder.onResolve({ filter: /^@procscope\/(core|collector|protocol)$/ }, ({ path }) =>
          ({ path: join(root, path.split("/")[1]!, "dist/index.js") }));
      },
    }],
  });
  assert(build.success && build.outputs.length === 1);
  const js = await build.outputs[0]!.text();
  const imports = new Bun.Transpiler({ loader: "js" }).scan(js).imports;
  for (const { path } of imports) {
    assert(isBuiltin(path) || (entry === "tui" &&
      /^(solid-js|@opentui\/solid)(\/|$)/.test(path)), `Unexpected import: ${path}`);
  }
  add(`dist/${entry}.js`, js);
}
const gui = "gui-experimental";
const manifest = await readFile(join(dist, gui, "plugin.toml"), "utf8");
assert(manifest.includes(`version = "${version}"`) && manifest.includes('entry = "init.js"'));
add(`dist/${gui}/plugin.toml`, manifest);
const init = await readFile(join(dist, gui, "init.js"), "utf8");
const requires = [...init.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(m => m[1]);
assert.deepEqual(new Set(requires), new Set(["@opencode/ui", "@opencode/plugin"]));
for (const { path } of new Bun.Transpiler({ loader: "js" }).scan(init).imports) {
  assert(["@opencode/ui", "@opencode/plugin"].includes(path), path);
}
add(`dist/${gui}/init.js`, init);
for (const entry of Object.values(entries) as string[]) assert(files[`${name}/${entry.slice(2)}`]);
const zip = zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) });
const check = unzipSync(zip);
for (const [key, data] of Object.entries(files)) assert(Buffer.from(data).equals(check[key]!));
const filename = `${name}-v${version}.zip`;
const checksum = `${createHash("sha256").update(zip).digest("hex")}  ${filename}\n`;
await mkdir(out, { recursive: true });
await writeFile(join(out, filename), zip);
await writeFile(join(out, "SHA256SUMS"), checksum);
console.log(checksum.trim());
