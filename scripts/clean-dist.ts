import { rmSync } from "node:fs";
import { packages } from "./release-packages.js";

// Only clear generated output for workspace packages, never dependency trees.
for (const name of packages) {
  rmSync(`packages/${name}/dist`, { recursive: true, force: true });
}
