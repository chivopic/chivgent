import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const desktopRoot = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const defaultArgs = process.platform === "win32"
  ? ["--win", "dir", "--publish", "never"]
  : process.platform === "darwin"
    ? ["--mac", "dir", "--publish", "never"]
    : ["--linux", "dir", "--publish", "never"];

const builderArgs = args.length > 0 ? [...args] : [...defaultArgs];

// Reuse the locally installed Electron runtime when packaging for the host platform
// to avoid redundant 140MB network downloads.
const isCrossTarget =
  (process.platform !== "win32" && builderArgs.includes("--win")) ||
  (process.platform !== "darwin" && builderArgs.includes("--mac")) ||
  (process.platform !== "linux" && builderArgs.includes("--linux"));
const localElectronDist = resolve(desktopRoot, "node_modules/electron/dist");
if (!isCrossTarget && existsSync(localElectronDist) && !builderArgs.some((arg) => arg.includes("electronDist"))) {
  builderArgs.push(`-c.electronDist=${localElectronDist}`);
}

const binName = process.platform === "win32" ? "electron-builder.cmd" : "electron-builder";
const binPath = resolve(desktopRoot, "node_modules/.bin", binName);

const result = spawnSync(binPath, builderArgs, {
  cwd: desktopRoot,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  },
});

if (result.error !== undefined) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
