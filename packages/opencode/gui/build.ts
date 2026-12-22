const { version } = await Bun.file("package.json").json();
const outdir = process.env.PROCSCOPE_GUI_OUTDIR || "dist/gui-experimental";
const build = await Bun.build({
  entrypoints: ["gui/init.ts"],
  format: "cjs",
  target: "browser",
  minify: { whitespace: true }, // Omit checkout-specific source path comments.
  tsconfig: "../../tsconfig.json",
  external: ["@opencode/plugin", "@opencode/ui"],
  outdir,
});
if (!build.success) throw new AggregateError(build.logs, "Desktop bundle failed");
const manifest = await Bun.file("gui/plugin.toml").text();
await Bun.write(`${outdir}/plugin.toml`, manifest.replace(/^version = .*$/m, `version = "${version}"`));
