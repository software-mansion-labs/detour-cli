import fs from "node:fs";
import path from "node:path";
import { CLI_NAME, CLI_PACKAGE_NAME } from "../../constants";
import { detectPackageManager, type PackageManager } from "./package-manager";

const BIN_NAMES = [CLI_NAME, `${CLI_NAME}.cmd`, `${CLI_NAME}.ps1`] as const;

/** Whether `dir` itself has the CLI's bin in `node_modules/.bin`. */
export function hasCliBin(dir: string): boolean {
  const binDir = path.join(dir, "node_modules", ".bin");
  return BIN_NAMES.some((name) => fs.existsSync(path.join(binDir, name)));
}

/** Whether the CLI's bin is installed in `dir` or a directory above it, as a hoisting monorepo keeps it. */
export function isCliInstalled(dir: string): boolean {
  let current = path.resolve(dir);
  while (true) {
    if (hasCliBin(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The CLI under `manager`: the installed bin, else a one-off download of the package. Yarn downloads
 * with npx, as Yarn 1 has no `dlx`. Never `npx detour` uninstalled: that is another package.
 */
export function cliCommandFor(manager: PackageManager, installed: boolean): string {
  switch (manager) {
    case "pnpm":
      return installed ? `pnpm exec ${CLI_NAME}` : `pnpm dlx ${CLI_PACKAGE_NAME}`;
    case "yarn":
      return installed ? `yarn ${CLI_NAME}` : `npx ${CLI_PACKAGE_NAME}`;
    case "bun":
      return installed ? `bunx ${CLI_NAME}` : `bunx ${CLI_PACKAGE_NAME}`;
    default:
      return installed ? `npx ${CLI_NAME}` : `npx ${CLI_PACKAGE_NAME}`;
  }
}

/** How the CLI runs as pasted in `projectRoot`; every command the CLI prints starts with it. */
export function resolveCliCommand(projectRoot: string): string {
  return cliCommandFor(detectPackageManager(projectRoot), isCliInstalled(projectRoot));
}
