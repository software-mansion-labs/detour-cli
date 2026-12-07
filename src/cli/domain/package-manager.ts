import fs from "node:fs";
import path from "node:path";
import { PACKAGE_NAME } from "../../constants";

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

const LOCKFILES: Array<{ manager: PackageManager; files: string[] }> = [
  { manager: "pnpm", files: ["pnpm-lock.yaml"] },
  { manager: "yarn", files: ["yarn.lock"] },
  { manager: "bun", files: ["bun.lockb", "bun.lock"] },
  { manager: "npm", files: ["package-lock.json"] },
];

/**
 * The package manager that owns `dir`: the nearest lockfile at or above it (a
 * monorepo keeps one at its root), else the one running this process, else npm.
 */
export function detectPackageManager(dir: string): PackageManager {
  let current = path.resolve(dir);
  while (true) {
    for (const row of LOCKFILES) {
      if (row.files.some((file) => fs.existsSync(path.join(current, file)))) return row.manager;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const userAgent = process.env["npm_config_user_agent"] || "";
  if (userAgent.startsWith("pnpm")) return "pnpm";
  if (userAgent.startsWith("yarn")) return "yarn";
  if (userAgent.startsWith("bun")) return "bun";
  return "npm";
}

function declaresAny(dir: string, names: readonly string[]): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    return ["dependencies", "devDependencies", "peerDependencies"].some((field) => names.some((name) => Boolean(pkg[field]?.[name])));
  } catch {
    return false;
  }
}

/** Whether `dir`'s package.json already declares the Detour Experiments package. */
export function declaresSdk(dir: string): boolean {
  return declaresAny(dir, [PACKAGE_NAME]);
}

export function declaresReactNative(dir: string): boolean {
  return declaresAny(dir, ["expo", "react-native"]);
}

/** The argv that adds the Detour Experiments package to the package in the current directory. */
export function addSdkCommand(manager: PackageManager): string[] {
  return [manager, manager === "npm" ? "install" : "add", PACKAGE_NAME];
}
