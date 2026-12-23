import fs from "node:fs";
import path from "node:path";

import { EXPERIMENTS_DIR } from "../../config";
import type { UnlocatedScreen } from "../../mcp/capture";
import { APP_MAP_KEY, type ScreenMap } from "../../types/screen-map";
import { resolveCliCommand } from "./resolve-cli";

/**
 * Both halves of the staging contract live in this file on purpose: the filename is the asset
 * hash, and nothing else records that.
 */
function stagedScreensDir(projectRoot: string): string {
  return path.join(projectRoot, EXPERIMENTS_DIR, "screens");
}

/**
 * Creates the staging directory. It ignores itself, so nothing staged can be
 * committed and the app's own .gitignore needs no line for it.
 */
function ensureStagedScreensDir(projectRoot: string): string {
  const dir = stagedScreensDir(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  const ignoreFile = path.join(projectRoot, EXPERIMENTS_DIR, ".gitignore");
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, "*\n");
  return dir;
}

/** The whole App's files are `_app.*`: an Experiment key starts with a letter, so none can take the name. */
function stagedName(experimentKey: string): string {
  return experimentKey === APP_MAP_KEY ? "_app" : experimentKey;
}

function mapPath(projectRoot: string, experimentKey: string): string {
  return path.join(stagedScreensDir(projectRoot), `${stagedName(experimentKey)}.map.json`);
}

function reportPath(projectRoot: string, experimentKey: string): string {
  return path.join(stagedScreensDir(projectRoot), `${stagedName(experimentKey)}.capture.json`);
}

function assetPath(projectRoot: string, hash: string): string {
  return path.join(stagedScreensDir(projectRoot), `${hash}.png`);
}

/**
 * Every asset hash the map depends on, deduped. Mirrors the dashboard's `referencedHashes`: publish
 * must check these, not what is on disk, or a half-staged directory becomes a remote 409.
 */
function referencedHashes(map: ScreenMap): string[] {
  const hashes = new Set<string>();
  for (const screen of map.screens) {
    for (const shot of screen.shots) hashes.add(shot.hash);
  }
  return [...hashes];
}

/** Staged next to the project so a failed publish can be retried without re-shooting. */
export function stageAssets(projectRoot: string, assets: Map<string, Buffer>): string {
  const dir = ensureStagedScreensDir(projectRoot);
  for (const [hash, bytes] of assets) {
    fs.writeFileSync(assetPath(projectRoot, hash), bytes);
  }
  return dir;
}

export function writeStagedMap(projectRoot: string, map: ScreenMap): string {
  ensureStagedScreensDir(projectRoot);
  const file = mapPath(projectRoot, map.experimentKey);
  fs.writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`);
  return file;
}

export function readStagedMap(projectRoot: string, experimentKey: string): ScreenMap {
  const file = mapPath(projectRoot, experimentKey);
  if (!fs.existsSync(file)) {
    const target = experimentKey === APP_MAP_KEY ? { name: "the whole App", arg: "--app" } : { name: experimentKey, arg: experimentKey };
    throw new Error(
      `Nothing captured for ${target.name} (no ${file}). Run \`${resolveCliCommand(projectRoot)} capture ${target.arg}\` first.`
    );
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as ScreenMap;
}

/**
 * Absent files are skipped rather than throwing; call `missingStagedAssets` to find out what a
 * caller is about to publish without.
 */
export function loadStagedAssets(projectRoot: string, map: ScreenMap): Map<string, Buffer> {
  const assets = new Map<string, Buffer>();
  for (const hash of referencedHashes(map)) {
    const file = assetPath(projectRoot, hash);
    if (fs.existsSync(file)) assets.set(hash, fs.readFileSync(file));
  }
  return assets;
}

/** Map hashes with no staged PNG, as paths the developer can go and look for. */
export function missingStagedAssets(
  projectRoot: string,
  map: ScreenMap,
  assets: Map<string, Buffer>
): string[] {
  return referencedHashes(map)
    .filter((hash) => !assets.has(hash))
    .map((hash) => assetPath(projectRoot, hash));
}

/**
 * What capture had to say about a run, kept beside the map so the MCP server, which cannot run
 * capture itself, can pass it on. The map's schema has no room for it, and must not grow any.
 */
export type StagedCaptureReport = {
  /** The `generatedAt` of the map this report belongs to. */
  generatedAt: string;
  warnings: string[];
  unlocated: UnlocatedScreen[];
};

export function writeStagedReport(
  projectRoot: string,
  experimentKey: string,
  report: StagedCaptureReport
): string {
  ensureStagedScreensDir(projectRoot);
  const file = reportPath(projectRoot, experimentKey);
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}

/** Null when there is no report, or it belongs to a different capture of the map. */
export function readStagedReport(projectRoot: string, map: ScreenMap): StagedCaptureReport | null {
  const file = reportPath(projectRoot, map.experimentKey);
  if (!fs.existsSync(file)) return null;
  try {
    const report = JSON.parse(fs.readFileSync(file, "utf8")) as StagedCaptureReport;
    return report.generatedAt === map.generatedAt ? report : null;
  } catch {
    return null;
  }
}
