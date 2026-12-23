import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveCliCommand } from "./resolve-cli";

/**
 * The file that points Detour Experiments at an app or a shared package. It is committed and holds
 * no secrets; every path in it is relative to the file.
 */
export const CONFIG_FILENAME = "detour-experiments.config.json";

const DEFAULT_TSCONFIG = "./tsconfig.json";

const configSchema = z.strictObject({
  $schema: z.string().optional(),
  /** The dashboard App. Absent in a library config, and in an app's until `login` adds it. */
  appId: z.string().min(1).optional(),
  /** The module whose default export is `defineRegistry([...])`. */
  registry: z.string().min(1),
  /** The tsconfig every registry link is resolved through. */
  tsconfig: z.string().min(1).optional(),
  /** The Expo Router app directory, for capture. */
  appDir: z.string().min(1).optional(),
});

export type ProjectConfig = {
  /** Absolute path of the `detour-experiments.config.json` this was read from. */
  path: string;
  /** Its directory. Relative config paths and capture staging (`.detour-experiments/`) hang off it. */
  dir: string;
  /** Undefined for a library config, and for an app's until `login` adds it. */
  appId?: string | undefined;
  registryPath: string;
  tsconfigPath: string;
  /** Only when the config names one; capture falls back to `app` and `src/app`. */
  appDir?: string | undefined;
};

/** Raised when no config is found or the one found is invalid. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function describeIssue(issue: z.core.$ZodIssue, raw: unknown): string {
  const field = issue.path.join(".");
  if (!field) return issue.message;
  const present =
    typeof raw === "object" &&
    raw !== null &&
    Object.prototype.hasOwnProperty.call(raw, issue.path[0] as string);
  if (issue.code === "unrecognized_keys") return issue.message;
  return present ? `"${field}": ${issue.message}` : `"${field}" is required`;
}

/** Reads and validates one config file. */
export function readConfigFile(configPath: string): ProjectConfig {
  const absolute = path.resolve(configPath);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(absolute, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read ${absolute}: ${reason}`);
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => describeIssue(issue, raw));
    throw new ConfigError(`Invalid ${absolute}: ${problems.join("; ")}.`);
  }

  const dir = path.dirname(absolute);
  const data = parsed.data;
  return {
    path: absolute,
    dir,
    ...(data.appId ? { appId: data.appId } : {}),
    registryPath: path.resolve(dir, data.registry),
    tsconfigPath: path.resolve(dir, data.tsconfig ?? DEFAULT_TSCONFIG),
    ...(data.appDir ? { appDir: path.resolve(dir, data.appDir) } : {}),
  };
}

/** The nearest `detour-experiments.config.json` at or above `cwd`, or null. */
export function findConfigPath(cwd: string): string | null {
  let dir = path.resolve(cwd);
  while (true) {
    const candidate = path.join(dir, CONFIG_FILENAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The config a command runs against: `--config` when given (a file, or a
 * directory holding one), else the nearest ancestor's.
 */
export function loadConfig(opts: { cwd: string; configPath?: string | undefined }): ProjectConfig {
  if (opts.configPath) {
    let target = path.resolve(opts.cwd, opts.configPath);
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      target = path.join(target, CONFIG_FILENAME);
    }
    if (!fs.existsSync(target)) {
      throw new ConfigError(`--config points at ${target}, which does not exist.`);
    }
    return readConfigFile(target);
  }

  const found = findConfigPath(opts.cwd);
  if (!found) {
    throw new ConfigError(
      `No ${CONFIG_FILENAME} in ${path.resolve(opts.cwd)} or any directory above it. ` +
        `Run \`${resolveCliCommand(opts.cwd)} init\` in your app, or pass --config <path>.`
    );
  }
  return readConfigFile(found);
}

/** ` --config <path>` when a command run from `cwd` would not find `config` by itself, else "". */
export function configFlag(config: ProjectConfig, cwd: string = process.cwd()): string {
  if (findConfigPath(cwd) === config.path) return "";
  const relative = path.relative(cwd, config.path);
  return ` --config ${shellArg(relative.startsWith("..") ? config.path : relative)}`;
}

/** `value` as one word of a POSIX shell command, quoted only when it needs to be. */
export function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

export function requireAppId(config: ProjectConfig): string {
  if (!config.appId) {
    const cli = resolveCliCommand(config.dir);
    throw new ConfigError(
      `${config.path} has no "appId". For an app, run \`${cli} login\`, which adds it. ` +
        `A library config has none and can only run \`${cli} doctor\`: pass --config <path> for an app's config.`
    );
  }
  return config.appId;
}

/** Writes `appId` into a config file that has none, after `$schema` and before the rest. */
export function addAppId(configPath: string, appId: string): void {
  const { $schema, ...rest } = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const next = { ...($schema === undefined ? {} : { $schema }), appId, ...rest };
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

/**
 * Pulls the global `--config <path>` / `--config=<path>` out of argv, so it works
 * before or after the subcommand.
 */
export function extractConfigFlag(argv: readonly string[]): {
  argv: string[];
  configPath?: string;
} {
  const rest: string[] = [];
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new ConfigError("--config needs a path.");
      }
      configPath = value;
      i++;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      rest.push(arg);
    }
  }
  return configPath !== undefined ? { argv: rest, configPath } : { argv: rest };
}

export function dependsOnExpoRouter(dir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.["expo-router"] ?? pkg.devDependencies?.["expo-router"]);
  } catch {
    return false;
  }
}

/**
 * The Expo Router app directory: the config's `appDir`, else `app` and then `src/app` beside the
 * config. The fallback is tried only for an app that depends on `expo-router`.
 */
export function resolveAppDir(config: ProjectConfig): string | null {
  if (config.appDir) return fs.existsSync(config.appDir) ? config.appDir : null;
  if (!dependsOnExpoRouter(config.dir)) return null;
  for (const candidate of [path.join(config.dir, "app"), path.join(config.dir, "src", "app")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
