import { test, expect } from "bun:test";
import { join } from "node:path";
import { aggregateMetrics, type AttributedProcessNode, type KillTreeRequest } from "@procscope/protocol";

type Ui = {
  children?: Ui[];
  text?: string;
  key?: string;
  w?: number | string;
  h?: number | string;
  minH?: number;
  pl?: number;
  px?: number;
  pad?: number;
  gap?: number;
  shrink?: boolean;
  scrollY?: boolean;
  size?: number | string;
  weight?: string;
  icon?: string;
  role?: string;
  label?: string;
  wrap?: boolean;
  selectable?: boolean;
  focusable?: boolean;
  onKey?: () => void;
  tabular?: boolean;
  fill?: string;
  textAlign?: string;
  variant?: string;
  onPress?: () => void;
};
const flatten = (ui: Ui): Ui[] => [ui, ...(ui.children ?? []).filter(Boolean).flatMap(flatten)];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const proc = (
  pid: number,
  sessionId: string | null,
  closed = false,
  children: AttributedProcessNode[] = [],
): AttributedProcessNode => ({
  sample: {
    pid,
    startedAt: pid,
    parentPid: pid === 23 ? 22 : pid > 500 ? 500 : null,
    timestamp: 200,
    io: null,
    gpu: null,
    name: `worker${pid}`,
    rssBytes: 1048576,
    cpuPercent: 1,
    ports: [{ protocol: "tcp", address: "127.0.0.1", port: 8888 }],
    commandLine: "worker --token=DO_NOT_DISPLAY",
  },
  attribution: {
    sessionId,
    sessionTitle: sessionId,
    sessionClosedAt: closed ? 100 : null,
    sessionClosedReason: closed ? "session.archived" : null,
    agentId: null,
    toolId: null,
    toolName: null,
    command: null,
    runId: null,
    harness: "opencode",
    method: "pid-lineage",
    confidence: 1,
  },
  orphan: closed ? "confirmed" : "active",
  children,
});

test("shipped Desktop bundle: home, global tree, filters, selection, actions and recovery", async () => {
  const path = process.env.PROCSCOPE_GUI_OUTDIR ?? join(import.meta.dir, "../dist/gui-experimental");
  const source = await Bun.file(join(path, "init.js")).text();
  expect(source).not.toContain("当前对话");
  const callbacks: Record<string, () => void> = {};
  const signal = (key: string) => ({
    Connect(fn: () => void) {
      callbacks[key] = fn;
    },
  });
  let routed = "",
    host = "local",
    offline = false,
    opened = "",
    snapshots = 0;
  const kills: KillTreeRequest[] = [];
  let candidates = [23, 22];
  let malformed: unknown,
    narrow = false;
  const abandoned = proc(22, "old", true, [proc(23, "old", true)]);
  const tree = proc(20, null, false, [proc(21, "other", false, [abandoned])]);
  let roots = [tree, proc(24, null), proc(25, "live"), proc(26, null), abandoned];
  let live = ["a", "b", "c"];
  let inventory: string[] | undefined, failed = false, hold = false, release!: () => void;
  let leafStart = 23, leafParent = 22;
  const syncs: { closedSessionIds: string[]; openSessionIds: string[]; sequence: number }[] = [];
  const services = {
    I18n: { Locale: () => ({ tag: "zh-CN" }) },
    Server: {
      Connected: signal("network"),
      async RpcAsync(id: string, method: string, req: unknown, options: { server: string }) {
        expect([id, options.server]).toEqual(["procscope", "local"]);
        if (method === "syncTabs") {
          syncs.push(req as typeof syncs[number]);
          if (hold) {
            hold = false;
            await new Promise<void>(done => { release = done; });
          }
          return { ok: true, status: 200, json: { output: { closedSessionCount: 0, confirmedOrphanCount: 0 } } };
        }
        if (method === "snapshot") {
          snapshots++;
          expect(req).toEqual({ harness: "opencode" });
          const nodes = [...roots];
          for (const n of nodes) nodes.push(...n.children);
          const output = {
            timestamp: 200,
            roots,
            alerts: [],
            totals: aggregateMetrics(nodes.map((n) => n.sample)),
          };
          return {
            ok: !offline,
            status: offline ? 503 : 200,
            json: JSON.parse(JSON.stringify(malformed ?? { output })),
          };
        }
        if (method === "history") {
          const { tree } = req as { tree?: { pid: number } };
          return { ok: true, status: 200, json: { output: { until: 10000, points: [
            { timestamp: 9900, cpu: tree?.pid ?? 7, rss: 1048576, gpu: null, vram: null, read: null, write: null },
          ] } } };
        }
        expect(method).toBe("killTree");
        const request = req as KillTreeRequest;
        kills.push(request);
        return {
          ok: true,
          status: 200,
          json: {
            output: {
              dryRun: request.dryRun,
              candidates,
              killed: request.dryRun ? [] : [23, 22],
              blocked: [],
              ...(request.dryRun && {
                confirmationToken: "mock",
                identities: candidates.map(pid => ({
                  pid, startedAt: pid === 23 ? leafStart : pid, parentPid: pid === 23 ? leafParent : pid > 500 ? 500 : null,
                })),
              }),
            },
          },
        };
      },
    },
    Servers: { Current: () => host, List: () => [{ key: "local" }], Changed: signal("server") },
    Sessions: {
      Open: () => {
        if (failed) throw Error("inventory unavailable");
        return (inventory ?? live).filter(id => id !== "draft").map(id => ({ id, serverId: "local" }));
      },
      Routed: () => (routed ? { id: routed, serverId: host } : null),
    },
    Tabs: {
      List: () => live.map(id => ({ id, server: "local", title: id, kind: id === "draft" ? "draft" : "session",
        ...(id !== "draft" && { sessionId: id }) })),
      Changed: signal("tabs"),
    },
    App: { VisibilityChanged: signal("visible") },
    Layout: { Narrow: () => narrow },
    Dialog: {
      Open(id: string) {
        opened = id;
      },
    },
  };
  const view = { Handler: (fn: () => void) => fn };
  const handle = { Refresh() {} };
  const commands: Record<string, () => void> = {};
  type Contribution = { at: string; id: string; size?: string; render: (view: unknown) => Ui };
  let footer!: Contribution, dialog!: Contribution;
  const ctx = {
    GetService: (key: keyof typeof services) => services[key],
    AddSlot(c: Contribution) {
      footer = c;
      return handle;
    },
    AddDialog(c: Contribution) {
      dialog = c;
      return handle;
    },
    AddCommand(c: { slash: { name: string }; run: () => void }) {
      commands[c.slash.name] = c.run;
      return handle;
    },
  };
  const box = (props: Ui, children: Ui[]) => ({ ...props, children: children.filter(Boolean) });
  // v2.6.6 ui_nodes.rs reads `text` only; never let accessibility labels
  // make a blank native button look correct in the rendered tree.
  const ui = {
    row: box,
    col: box,
    frame: box,
    button: ({ text, onPress, variant, key, size, label }: Ui) => {
      expect(text?.trim()).toBeTruthy();
      expect(label).toBe(text);
      return { text, onPress, variant, key, size };
    },
    iconButton: (props: Ui) => {
      expect(props.icon).toMatch(/^chevron-(right|down)$/);
      expect(props.label).toMatch(/^(展开|收起|Expand|Collapse).+/);
      return props;
    },
    text: (text: string, props: Ui) => ({ ...props, text }),
  };
  const mod = { exports: (_: unknown) => {} };
  new Function("module", "require", "setInterval", source)(
    mod,
    (name: string) => (name === "@opencode/ui" ? ui : { defineWindow: (fn: unknown) => fn }),
    () => 0,
  );
  mod.exports(ctx);
  const render = (c = dialog) => flatten(c.render(view));
  const text = (c = dialog) =>
    render(c)
      .map((x) => x.text)
      .join("|");
  const click = (label: string, c = dialog) => {
    const item = render(c).find((x) => x.text === label && x.onPress);
    expect(item?.onPress).toBeFunction();
    item!.onPress!();
  };
  const value = (key: string, c = dialog) => render(c).find((x) => x.key === key)?.text;
  const jobs = () => render().filter((x) => x.key?.startsWith("job-"));
  function inspect(pid: number, keyboard = false) {
    const item = jobs().find((x) => x.key === `job-${pid}-${pid}`)!;
    const action = flatten(item).find((x) => x.role === "button")!;
    expect(action.focusable).toBe(true);
    expect(action.label).toContain(`PID${pid}`);
    if (keyboard) action.onKey!();
    else action.onPress!();
  }
  expect(text()).toContain("正在读取");
  expect(text()).not.toContain("全部后台(0)");
  expect(value("procscope-count", footer)).toBeUndefined();
  await tick();
  expect(footer.at).toBe("sidebar.footer");
  expect(value("procscope-count", footer)).toBe("7");
  expect(value("procscope-cpu", footer)).toBe("7.0%");
  expect(value("procscope-memory", footer)).toBe("7.0MiB");
  expect(text(footer)).toContain("残留2个进程");
  expect(text(footer)).toContain("Still Running?");
  expect(text(footer)).toContain("后台进程监控");
  routed = "a";
  callbacks.tabs!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual([]);
  const baseline = syncs.length;
  inventory = ["a", "b", "c"];
  live = ["a"];
  callbacks.tabs!();
  await tick();
  for (let i = 0; i < 3; i++) {
    failed = i === 1;
    commands.stillrunning!();
    await tick();
  }
  expect(syncs).toHaveLength(baseline);
  inventory = undefined;
  commands.stillrunning!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual([]);
  commands.stillrunning!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual(["b", "c"]);
  routed = "";
  live = ["draft"];
  callbacks.tabs!();
  await tick();
  commands.stillrunning!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual(["a"]);
  live = ["a"];
  callbacks.tabs!();
  await tick();
  expect(syncs.at(-1)?.openSessionIds).toEqual(["a"]);
  // A pending close cancelled by reopening cannot consume the baseline.
  live = ["draft"];
  callbacks.tabs!();
  await tick();
  live = ["a"];
  callbacks.tabs!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual([]);
  // Closing RPC held in flight; the newer, identical-to-baseline open
  // inventory must be sent before the older acknowledgement returns.
  live = ["draft"];
  callbacks.tabs!();
  await tick();
  hold = true;
  commands.stillrunning!();
  await tick();
  expect(syncs.at(-1)?.closedSessionIds).toEqual(["a"]);
  const pendingCount = syncs.length;
  commands.stillrunning!();
  await tick();
  expect(syncs).toHaveLength(pendingCount);
  live = ["a"];
  callbacks.tabs!();
  await tick();
  expect(syncs.at(-1)?.openSessionIds).toEqual(["a"]);
  release();
  await tick();
  expect(syncs.every((r, i) => r.sequence > (syncs[i - 1]?.sequence ?? 0))).toBe(true);
  const beforeEmpty = syncs.length;
  live = [];
  callbacks.tabs!();
  await tick();
  expect(syncs).toHaveLength(beforeEmpty);
  expect(syncs.at(-1)?.closedSessionIds).toEqual([]);
  commands.stillrunning!();
  await tick();
  click("全局曲线");
  await tick();
  expect(text()).toContain("█  7.00%");
  click("15分钟");
  await tick();
  expect(text()).toContain("最近15分钟");
  click("English");
  await tick();
  expect(text()).toContain("GPU No data");
  inspect(22);
  click("Tree history");
  await tick();
  expect(text()).toContain("█  22.00%");
  click("中文");
  await tick();
  click("管理", footer);
  await tick();
  expect(opened).toBe(dialog.id);
  expect(dialog.size).toBe("x-large");
  expect(dialog.render(view)).toMatchObject({ w: "full", h: "full", scrollY: true, minH: 0 });
  expect(text()).toContain("全部后台(7)");
  expect(value("summary-total")).toBe("7");
  expect(
    render()
      .filter((x) => x.variant)
      .slice(2, 6)
      .map((x) => x.text),
  ).toEqual(["全部后台(7)", "已关闭残留(2)", "未关联(3)", "刷新"]);
  const header = render().find((x) => x.key === "process-header")!;
  expect(header.children!.map((x) => x.text)).toEqual(["进程", "PID", "CPU", "内存", "状态"]);
  for (const col of ["pid", "cpu", "rss", "status"]) {
    const widths = render()
      .filter((x) => x.key === col)
      .map((x) => x.w);
    expect(widths).toHaveLength(8);
    expect(new Set(widths).size).toBe(1);
    expect(typeof widths[0]).toBe("number");
  }
  expect(render().find((x) => x.key === "cpu")).toMatchObject({ textAlign: "end", tabular: true });
  expect(text()).toContain("worker26");
  render().find((x) => x.label === "收起worker20")!.onPress!();
  expect(text()).not.toContain("worker22");
  render().find((x) => x.label === "展开worker20")!.onPress!();
  inspect(20, true);
  expect(text()).toContain("仅查看");
  expect(render().find((x) => x.key === "process-details")).toBeDefined();
  expect(text()).not.toContain("强制结束");
  expect(text()).not.toContain("DO_NOT_DISPLAY");
  click("返回列表");
  expect(render().find((x) => x.key === "job-20-20")?.fill).toBe("surface-selected");
  click("未关联(3)");
  expect(text()).not.toContain("worker21");
  routed = "other";
  callbacks.tabs!();
  await tick();
  expect(value("procscope-count", footer)).toBe("7");
  commands.orphans!();
  await tick();
  expect(text()).not.toContain("worker20");
  inspect(22);
  expect(text()).toContain("tcp:8888");
  const fields = flatten(render().find((x) => x.key === "process-details")!);
  for (const name of ["PID", "父PID", "已运行", "CPU", "内存", "端口", "命令", "对话"]) {
    expect(fields.some((x) => x.text === name)).toBe(true);
  }
  for (const [start, parent] of [[24, 22], [23, 21]] as const) {
    leafStart = start;
    leafParent = parent;
    click("正常终止…");
    await tick();
    expect(text()).not.toContain("确认执行");
    expect(text()).toContain("进程树已变化");
  }
  expect(kills.splice(0).map(k => k.dryRun)).toEqual([true, true]);
  leafStart = 23;
  leafParent = 22;
  click("正常终止…");
  await tick();
  expect(text()).toContain("23 → 22");
  click("取消");
  expect(kills).toHaveLength(1);
  click("强制结束…");
  await tick();
  const confirm = render().find((x) => x.text === "确认执行")!.onPress!;
  confirm();
  confirm();
  await tick();
  expect(kills.map((k) => [k.dryRun, k.force])).toEqual([
    [true, false],
    [true, true],
    [false, true],
  ]);
  click("正常终止…");
  await tick();
  const stale = render().find((x) => x.text === "确认执行")!.onPress!;
  host = "remote";
  callbacks.server!();
  stale();
  await tick();
  expect(kills).toHaveLength(4);
  expect(text()).toContain("未连接本机");
  host = "local";
  offline = true;
  callbacks.server!();
  await tick();
  expect(text()).toContain("503");
  expect(text()).not.toContain("全部后台(0)");
  expect(value("summary-total")).toBeUndefined();
  offline = false;
  roots = [proc(50, null)];
  click("重试");
  await tick();
  commands.procscope!();
  await tick();
  expect(text()).toContain("worker50");
  expect(value("procscope-count", footer)).toBe("1");
  // Observed service: one host root, nested anonymous workers and console wrappers.
  const hostNode = proc(100, null),
    consoleNode = proc(101, null);
  hostNode.sample.name = "opencode-cli.exe";
  consoleNode.sample.name = "conhost.exe";
  consoleNode.children = [proc(102, null, false, [proc(103, null)])];
  hostNode.children = [consoleNode, proc(104, null)];
  roots = [hostNode];
  routed = "";
  narrow = true;
  click("刷新");
  await tick();
  expect(value("procscope-count", footer)).toBe("3");
  expect(value("summary-total")).toBe("3");
  expect(text()).toContain("未关联(3)");
  expect(text()).not.toContain("conhost.exe");
  click("已关闭残留(0)");
  expect(text()).toContain("此分类暂无进程");
  click("全部后台(3)");
  inspect(102);
  expect(text()).toContain("仅查看");
  expect(text()).not.toContain("正常终止");
  for (const bad of [
    { output: { roots: null } },
    { error: "secret" },
    { output: { roots: [{}] } },
    { output: {} },
  ]) {
    malformed = bad;
    click(text().includes("重试") ? "重试" : "刷新");
    await tick();
    expect(value("procscope-count", footer)).toBeUndefined();
    expect(text()).not.toContain("未发现后台进程");
    expect(text()).not.toContain("全部后台(0)");
    expect(text()).not.toContain("secret");
    expect(text()).toContain("重试");
  }
  malformed = undefined;
  const old = snapshots;
  roots = [];
  click("重试");
  await tick();
  expect(snapshots).toBeGreaterThan(old);
  expect(text()).toContain("未发现后台进程");
  expect(value("summary-total")).toBe("0");
  expect(value("procscope-count", footer)).toBe("0");

  // 2.6.6 opencode-ui/dialog.rs clamps XLarge to (window - 32, window - 96).
  // Reproduce eight trees, including a deep branch, rather than 20 flat labels.
  const names = ["pythonw.exe", "node.exe", "powershell.exe", "opencode-cli-worker.exe"];
  roots = Array.from({ length: 8 }, (_, i) => proc(300 + i, null));
  let parent = roots[0]!;
  for (let i = 0; i < 12; i++) {
    const child = proc(400 + i, null);
    child.sample.name = names[i % 4]!;
    parent.children.push(child);
    parent = child;
  }
  const longName = "background-" + "language-server-".repeat(9) + "worker.exe";
  roots[7]!.sample.name = longName;
  narrow = false;
  click("刷新");
  await tick();
  expect(value("summary-trees")).toBe("8");
  expect(value("summary-total")).toBe("20");
  expect(jobs()).toHaveLength(20);
  expect(render().find((x) => x.key === "summary-total")!.size).toBe(21);
  expect(render().find((x) => x.text === "Still Running? · 后台进程管理")!.size).toBe(20);
  expect(render().find((x) => x.text === "刷新")!.size).toBe("large");
  const row = jobs().find((x) => x.key === "job-410-410")!;
  const line = row.children![0]!;
  const [indent, press] = line.children!;
  expect(flatten(row).find((x) => /^↳\d+ powershell\.exe$/.test(x.text ?? ""))).toMatchObject({
    size: 16,
    weight: "semibold",
  });
  expect(flatten(row).find((x) => x.key === "cpu")?.size).toBe(15);
  expect(press!.children!.length).toBe(5);
  const fixed = press!.children!.slice(1).reduce((sum, x) => sum + Number(x.w), 0);
  for (const windowWidth of [768, 2000]) {
    const width = Math.min(880, windowWidth - 32);
    const body = dialog.render(view).children![0]!;
    // Include a conservative 16pt scroll gutter. These are budgets, not pixel measurements.
    const remaining =
      width -
      2 * body.pad! -
      16 -
      line.pl! -
      line.px! -
      Number(indent!.w) -
      line.gap! -
      fixed -
      4 * press!.gap!;
    expect(remaining).toBeGreaterThan(220);
    expect(body.shrink).toBe(false);
  }
  expect(Math.floor((680 - 220) / (line.minH! + 2))).toBeGreaterThanOrEqual(12);
  inspect(307);
  expect(render().find((x) => x.text === longName)).toMatchObject({ wrap: true, selectable: true });
  click("返回列表");
  narrow = true;
  expect(jobs()).toHaveLength(16);
  expect(jobs()[0]!.children!.length).toBe(2);
  const compactLine = jobs().find((x) => x.key === "job-410-410")!.children![0]!;
  const [compactIndent, compactPress] = compactLine.children!;
  expect(compactPress!.children!).toHaveLength(2);
  const smallCard = Math.min(880, 376 - 32);
  const compactName =
    smallCard -
    2 * dialog.render(view).children![0]!.pad! -
    16 -
    compactLine.pl! -
    compactLine.px! -
    Number(compactIndent!.w) -
    compactLine.gap! -
    compactPress!.gap! -
    Number(compactPress!.children![1]!.w);
  expect(compactName).toBeGreaterThanOrEqual(150);
  expect(flatten(jobs()[0]!).some((x) => x.text === "PID 300")).toBe(true);
  click("下一页");
  expect(jobs()).toHaveLength(4);
  inspect(307);
  click("刷新");
  await tick();
  click("返回列表");
  expect(text()).toContain("2/2页");
  expect(jobs().find((x) => x.fill === "surface-selected")?.key).toBe("job-307-307");
  click("上一页");
  expect(text()).toContain("1/2页");

  // Large preview on a short screen: the actions precede the unbounded PID
  // text and the entire view is a bounded native scroll container.
  const children = Array.from({ length: 70 }, (_, i) => proc(501 + i, "live"));
  candidates = [...children.map((n) => n.sample.pid), 500];
  roots = [proc(500, "live", false, children)];
  click("刷新");
  await tick();
  expect(text()).toContain("1/5页");
  inspect(500);
  expect(dialog.render(view)).toMatchObject({ h: "full", scrollY: true });
  expect(render().find((x) => x.text === "正常终止…")?.onPress).toBeFunction();
  click("强制结束…");
  await tick();
  const preview = dialog.render(view);
  expect(preview).toMatchObject({ scrollY: true, h: "full", minH: 0 });
  const controls = flatten(preview);
  const order = controls.findIndex((x) => x.text === candidates.join(" → "));
  expect(order).toBeGreaterThan(0);
  for (const label of ["取消", "确认执行"]) {
    const index = controls.findIndex((x) => x.text === label && x.onPress);
    expect(index).toBeGreaterThan(0);
    expect(index).toBeLessThan(order);
  }
  click("取消");
  expect(kills.at(-1)?.dryRun).toBe(true);
  click("返回列表");
  narrow = false;
  expect(jobs()).toHaveLength(32);
  click("下一页");
  click("下一页");
  expect(jobs()).toHaveLength(7);
  expect(text()).toContain("3/3页");
  expect(text()).not.toContain("下一页");
});
