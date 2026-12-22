export * from "./discovery.js";
export async function discoverAgentRoots() {
  const collector = createPlatformCollector();
  try {
    return await collector.discoverAgentRoots!();
  } finally {
    await collector.dispose();
  }
}
import { WindowsCollector } from "./platform/windows.js";
import { LinuxCollector } from "./platform/linux.js";
import { MacOSCollector } from "./platform/macos.js";
import type { CollectorOptions, OsCollector } from "./types.js";
export * from "./types.js";
export * from "./gpu/index.js";
export * from "./platform/windows.js";
export * from "./platform/linux.js";
export * from "./platform/macos.js";
export * from "./terminator.js";
export function createPlatformCollector(options: CollectorOptions = {}): OsCollector {
  switch (process.platform) {
    case "win32":
      return new WindowsCollector(options);
    case "linux":
      return new LinuxCollector(options);
    case "darwin":
      return new MacOSCollector(options);
    default:
      throw new Error("Unsupported platform");
  }
}
