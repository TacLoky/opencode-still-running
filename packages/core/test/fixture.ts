// Executed only by the live integration test.
const path = process.argv[2]!;
const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
if (process.argv[3] === "leaf") {
  // The parent owns this pipe. EOF also reaps the leaf on a failed assertion.
  void Bun.stdin
    .stream()
    .pipeTo(new WritableStream())
    .finally(() => process.exit(0));
  await Bun.write(path, JSON.stringify({ pid: process.pid, port: server.port }));
} else {
  const child = Bun.spawn([process.execPath, import.meta.path, path, "leaf"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "inherit",
  });
  console.log(JSON.stringify({ pid: child.pid, port: server.port }));
  process.on("exit", () => child.kill());
}
setInterval(() => {}, 1000);
