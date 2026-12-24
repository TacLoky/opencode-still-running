import type { AttributedProcessNode as Node } from "@procscope/protocol";
import { describe, memory, origin, safe, type Entry, type SortMode } from "../src/gui-state.js";
import { category, leftover, reason, status } from "../src/overlay-state.js";

const ui = require("@opencode/ui");

// 2.6.6 ui_nodes.rs: button() draws `text`. `label` alone only names the
// accessibility node. Keep the same words in both, including confirmation.
export function button(
  view: View,
  text: string,
  run: () => void,
  variant: ButtonVariant = "outline",
  key?: string,
) {
  return ui.button({
    text,
    label: text,
    variant,
    size: key === "procscope-manage" ? "small" : "normal",
    shrink: false,
    onPress: view.Handler(run),
    ...(key ? { key } : {}),
  });
}

const normal = { color: "text-base", weight: "medium" } as const;
const strong = { color: "text-strong", weight: "semibold" } as const;
const caption = (name: string, highlight = false) => ui.text(name, { size: 14, ...(highlight ? strong : normal) });
export function field(name: string, value: string, key: string, compact = false) {
  return ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
    compact ? ui.text(name, { size: 13, color: "text-base" }) : caption(name),
    ui.text(value, { key, size: compact ? 14 : 17, weight: "semibold", tabular: true, color: "text-strong" }),
  ]);
}
export const warning = (text: string) =>
  ui.row(
    {
      fill: "status-warning-bg",
      radius: 5,
      px: 7,
      py: 4,
      w: "full",
    },
    [ui.text(text, { size: 14, weight: "medium", color: "status-warning", wrap: true })],
  );

const widths = { pid: 68, cpu: 64, rss: 84, status: 80 };
const column = { grow: 1, shrink: true, minW: 110, truncate: true } as const;
const sessionColumn = { ...column, grow: 2, minW: 160 };
const line = { w: "full", gap: 6, px: 8, align: "center" } as const;
const disclosure = 22;
const flexible = { grow: 1, shrink: true, minW: 0 } as const;
function cell(key: keyof typeof widths, value: string, heading = false, alert = false, compact = false) {
  const numeric = key !== "status";
  return ui.text(value, {
    key,
    w: compact ? 84 : widths[key],
    wrap: compact,
    shrink: false,
    size: heading ? 14 : 15,
    tabular: numeric,
    textAlign: numeric ? "end" : "center",
    ...normal,
    ...(heading && { weight: "semibold" as const }),
    ...(alert && (numeric ? strong : { color: "status-warning", weight: "bold" } as const)),
  });
}

export function header(narrow: boolean, en = false, sort: SortMode = "tree") {
  return ui.row({ ...line, pl: line.px + disclosure + line.gap, key: "process-header", py: 6, fill: "surface-2", radius: 5 }, [
    ui.text(en ? "Process" : "进程", { ...(narrow ? flexible : column), size: 14, weight: "semibold", color: "text-base" }),
    !narrow && ui.text(en ? "Session" : "唤起对话", { ...sessionColumn, size: 14, weight: "semibold", color: "text-base" }),
    !narrow && cell("pid", "PID", true),
    !narrow && cell("cpu", sort === "cpu" ? "CPU ↓" : "CPU", true),
    !narrow && cell("rss", (en ? "RSS" : "内存") + (sort === "rss" ? " ↓" : ""), true),
    cell("status", en ? "Status" : "状态", true, false, narrow),
  ]);
}

export function processRow(
  view: View,
  { node, depth }: Entry,
  selected: boolean,
  narrow: boolean,
  choose: () => void,
  toggle: (() => void) | undefined,
  folded: boolean,
  en = false,
) {
  const p = node.sample;
  const session = origin(node, en);
  const sessionStyle = node.attribution.sessionId ? strong : category(node) === "shared"
    ? normal
    : { color: "text-weak", weight: "regular" } as const;
  const highCpu = p.cpuAvailable !== false && p.cpuPercent >= 5;
  const highRss = p.rssAvailable !== false && p.rssBytes >= 100 * 1024 * 1024;
  const cpu = p.cpuAvailable === false ? "—" : p.cpuPercent.toFixed(1) + "%";
  const rss = p.rssAvailable === false ? "—" : memory(p.rssBytes);
  const label = (depth > 3 ? `↳${depth} ` : "") + safe(p.name);
  const indent = Math.min(depth, 3) * (narrow ? 4 : 8);
  const branch = toggle
    ? ui.iconButton({
        icon: folded ? "chevron-right" : "chevron-down",
        expanded: !folded,
        label: (en ? folded ? "Expand " : "Collapse " : folded ? "展开" : "收起") + label,
        help: en ? folded ? "Expand children" : "Collapse children" : folded ? "展开子进程" : "收起子进程",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(toggle),
      })
    : undefined;
  // The disclosure is a sibling of the press target: expanding a branch
  // must never also open its details. Indentation stays in the name budget.
  const row = ui.row({ ...line, pl: line.px + indent, minH: 32 }, [
    ui.frame({ w: disclosure, shrink: false, align: "center" }, [branch]),
    ui.frame(
      {
        ...flexible,
        direction: "row",
        gap: line.gap,
        align: "center",
        minH: 32,
        role: "button",
        label: en ? `Inspect ${label}, PID${p.pid}` : `查看${label}详情，PID${p.pid}`,
        help: en ? `Inspect ${label}` : `查看${label}详情`,
        focusable: true,
        cursor: "pointer",
        onPress: view.Handler(choose),
        keys: ["Enter"],
        onKey: view.Handler(choose),
      },
      [
        ui.text(label, {
          ...(narrow ? flexible : column),
          truncate: true,
          size: 16,
          weight: "semibold",
          color: selected ? "text-interactive" : "text-strong",
        }),
        !narrow && ui.text(session, { ...sessionColumn, key: "session", size: 15, ...sessionStyle }),
        !narrow && cell("pid", String(p.pid)),
        !narrow && cell("cpu", cpu, false, highCpu),
        !narrow && cell("rss", rss, false, highRss),
        cell(
          "status",
          status(node, en),
          false,
          leftover(node),
          narrow,
        ),
      ],
    ),
  ]);
  return ui.col(
    {
      key: `job-${p.pid}-${p.startedAt}`,
      w: "full",
      shrink: false,
      radius: 5,
      fill: selected ? "surface-selected" : leftover(node) ? "status-warning-bg" : "surface-1",
      hover: "surface-hover",
    },
    [
      row,
      narrow &&
        ui.row({ ...line, wrap: true, pb: 6, justify: "between" }, [
          ui.text((en ? "Session: " : "唤起对话：") + session, {
            w: "full", key: "session", size: 14, ...sessionStyle, truncate: true,
          }),
          caption(`PID ${p.pid}`),
          caption(`CPU ${cpu}`, highCpu),
          caption((en ? "RSS " : "内存") + rss, highRss),
        ]),
    ],
  );
}

function pair(label: string, value: string) {
  return ui.row({ ...flexible, gap: 6, align: "center" }, [
    ui.text(label, { size: 14, color: "text-base", w: 60, shrink: false }),
    ui.text(value, {
      ...flexible,
      size: 16,
      color: "text-strong",
      tabular: true,
      wrap: true,
      selectable: true,
    }),
  ]);
}
export function details(node: Node, narrow: boolean, controls: UiNode, en = false) {
  const p = node.sample,
    d = describe(node, en);
  const group = (...cells: UiNode[]) =>
    narrow ? ui.col({ w: "full", gap: 4 }, cells) : ui.row({ w: "full", gap: 10 }, cells);
  return ui.col(
    {
      key: "process-details",
      w: "full",
      gap: 14,
      pad: narrow ? 10 : 18,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      radius: 7,
    },
    [
      ui.col({ gap: 6, w: "full" }, [
        ui.text(d.name, {
          w: "full",
          weight: "semibold",
          size: 20,
          color: "text-strong",
          wrap: true,
          selectable: true,
        }),
        caption([d.status, reason(node.attribution.sessionClosedReason, en)].filter(Boolean).join(" · ")),
      ]),
      group(pair("PID", String(p.pid)), pair(en ? "PPID" : "父PID", String(p.parentPid ?? (en ? "Unknown" : "未知"))), pair(en ? "Uptime" : "已运行", d.age)),
      controls,
      group(
        pair("CPU", p.cpuAvailable === false ? "—" : p.cpuPercent.toFixed(1) + "%"),
        pair(en ? "RSS" : "内存", p.rssAvailable === false ? "—" : memory(p.rssBytes)),
        pair(en ? "Ports" : "端口", d.ports),
      ),
      p.io &&
        group(
          pair(en ? "Read" : "读取", memory(p.io.readBytesPerSec) + "/s"),
          pair(en ? "Write" : "写入", memory(p.io.writeBytesPerSec) + "/s"),
        ),
      pair(en ? "Cmd" : "命令", d.command),
      pair(en ? "Session" : "唤起对话", d.owner),
      !!d.tool && pair(en ? "Tool" : "唤起工具", d.tool),
      pair(en ? "Attribution" : "归属方式", d.method),
    ],
  );
}
