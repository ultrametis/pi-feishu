import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") {
  try {
    chmodSync(fileURLToPath(new URL("../dist/cli.js", import.meta.url)), 0o755);
  } catch {
    // Best-effort only; npm sets executable bits from the bin field on install.
  }
}
