import { EXPERIMENTS_DIR } from "../../config";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  assessCapture,
  openInAlert,
  type CaptureAssessment,
  type CaptureIssue,
} from "../domain/capture-plan";
import { routeParams } from "../domain/screen-graph";
import {
  runCapture,
  type BlockedResolution,
  type CaptureBlocker,
  type UnlocatedScreen,
} from "../../mcp/capture";
import {
  resolveDriver,
  type DeviceInfo,
  type DriverChoice,
  type MetroStatus,
  type Platform,
} from "../../mcp/device";
import { publishScreenMap } from "../../mcp/publish";
import { experimentPageUrl } from "../domain/dashboard";
import { stageAssets, writeStagedMap, writeStagedReport } from "../domain/staged-screens";
import type { CliUI } from "../ui/contract";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";

function formatIssues(issues: CaptureIssue[]): string {
  return issues.map((issue) => `${issue.message}\n  Fix: ${issue.fix}`).join("\n\n");
}

/**
 * The developer's confirmation, asked only in an interactive terminal.
 * DET-361: placeholder until the wording matching point 4.3 of the terms addendum.
 */
const NO_REAL_DATA_CONFIRMATION =
  "Is the app on this device free of real user data, with development data only?";

/** What capture is about to do, before it does it. */
function formatPlan(assessment: CaptureAssessment, neighbours: boolean): string {
  const lines: string[] = [];
  for (const screen of assessment.screens) {
    const marker = screen.role === "focus" ? "*" : " ";
    lines.push(`${marker} ${screen.route}  ${screen.title}`);
    lines.push(`    from ${screen.sourceFile}`);

    if (screen.deepLink) {
      lines.push(`    open ${screen.deepLink}`);
    } else {
      const missing = screen.params.filter((p) => !p.known).map((p) => p.name);
      lines.push(
        missing.length > 0
          ? `    open — needs a value for ${missing.join(", ")} (you will be asked, or can navigate there yourself)`
          : `    open — no deep link could be built`
      );
    }

    const variants = screen.experiments
      .map((e) => `${e.key} [${e.variants.join("/")}]`)
      .join(", ");
    if (variants) lines.push(`    variants ${variants}`);
    if (screen.triggerCount > 0) {
      lines.push(`    ${screen.triggerCount} trigger${screen.triggerCount === 1 ? "" : "s"}`);
    }
    lines.push("");
  }

  const count = assessment.screens.filter((screen) => screen.role === "neighbour").length;
  lines.push(
    count > 0
      ? `* = screen under test. Also captures ${count} neighbouring screen${count === 1 ? "" : "s"}, so the board shows how users reach it (skip with --no-neighbours).`
      : neighbours
        ? "* = screen under test."
        : "* = screen under test. Neighbouring screens are left out (--no-neighbours)."
  );
  return lines.join("\n");
}

const ARGENT_INSTALL = "npx @swmansion/argent@latest init -y";

const WITHOUT_ARGENT: Record<Exclude<DriverChoice["argent"], "used">, string> = {
  "not-installed": "Argent is not installed",
  declined: "Argent is not installed, and was not downloaded",
  unavailable: "Argent is installed but did not find the device",
};

/** Which driver runs the capture and, without Argent, what that costs. */
export function formatDriver(
  choice: DriverChoice,
  device: DeviceInfo | null,
  platform: Platform,
  appName: string | null
): string {
  const on = device ? ` on ${device.name} (${device.id})` : "";
  if (choice.argent === "used") {
    return `Argent${on}: it taps system prompts, detects sign-in screens and places event boxes on the board.`;
  }
  const tool = platform === "ios" ? "xcrun simctl" : "adb";
  const lost = [
    "places no event boxes on the board",
    "cannot tell a sign-in screen from the screen under test",
    ...(platform === "ios" ? [`leaves the iOS ${openInAlert(appName)} alert for you to tap on the simulator`] : []),
  ];
  return [
    `${tool}${on}. ${WITHOUT_ARGENT[choice.argent]}, so capture ${lost.slice(0, -1).join(", ")} and ${lost[lost.length - 1]}.`,
    "",
    `Install Argent so capture can tap system prompts and place event boxes: ${ARGENT_INSTALL}.` +
      (platform === "ios" ? " In Claude Desktop, the Code tab's iOS Simulator pane shows the device." : ""),
  ].join("\n");
}

/** The note for a screen capture could not reach; on iOS the deep-link alert is the usual culprit. */
export function stuckMessage(blocker: CaptureBlocker, platform: Platform, appName: string | null): string {
  if (platform !== "ios" || blocker.reason !== "unreachable") return blocker.message;
  return `${blocker.message}\niOS may be asking ${openInAlert(appName)} on the simulator — tap Open, then choose Try the deep link again.`;
}

/** Shots per screen vary with its variants, so the summary counts screens with at least one shot. */
function capturedScreens(screens: Array<{ shots: unknown[] }>): number {
  return screens.filter((screen) => screen.shots.length > 0).length;
}

/** Capture warnings, and the triggers that got no box, grouped by screen. */
export function formatCaptureWarnings(warnings: string[], unlocated: UnlocatedScreen[]): string {
  const lines = [...warnings];
  if (unlocated.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("No box for these triggers:");
    for (const screen of unlocated) {
      lines.push(`  ${screen.route}`);
      for (const trigger of screen.triggers) {
        const name = trigger.anchor ? `${trigger.metric} (${trigger.anchor})` : trigger.metric;
        lines.push(`    ${name} — ${trigger.sourceFile}:${trigger.line}`);
        lines.push(`      ${trigger.hint}`);
      }
    }
  }
  return lines.join("\n");
}

/**
 * A value for each dynamic segment of `routes`, asked at the prompt; a blank answer leaves that screen
 * to be walked to by hand. A run that cannot ask (`--yes`, `--json`) gives none.
 */
export async function promptRouteParams(
  ui: CliUI,
  routes: string[],
  canAsk: boolean
): Promise<Record<string, Record<string, string>>> {
  const params: Record<string, Record<string, string>> = {};
  if (!canAsk) return params;
  for (const route of routes) {
    const values: Record<string, string> = {};
    for (const name of routeParams(route)) {
      const value = await ui.text(`Value for "${name}" in ${route} — leave blank to walk there yourself`);
      if (value) values[name] = value;
    }
    if (Object.keys(values).length > 0) params[route] = values;
  }
  return params;
}

/** How a run ended; `blocked` and `incomplete` exit non-zero. */
export type CaptureStatus = "planned" | "blocked" | "cancelled" | "incomplete" | "staged" | "published";

export type CaptureOptions = {
  id?: string;
  platform?: string;
  scheme?: string;
  publish?: boolean;
  planOnly?: boolean;
  yes?: boolean;
  json?: boolean;
  /** A simulator UDID or an Android serial; without it, the first booted device. */
  device?: string;
  /** False plans only the screens under test (`--no-neighbours`). */
  neighbours?: boolean;
};

/** Seams, so tests need neither Argent, a simulator nor Metro. */
export type CaptureSeams = {
  resolveDriver?: typeof resolveDriver;
  metroStatus?: () => Promise<MetroStatus>;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * `planOnly` prints the plan without touching a device. The driver is resolved once, when nothing else
 * blocks, and named before the plan. An incomplete capture is never published.
 */
export async function runCaptureCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  opts: CaptureOptions,
  seams: CaptureSeams = {}
): Promise<{ status: CaptureStatus }> {
  const config = authFor(projectConfig);
  const projectRoot = projectConfig.dir;
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const canAsk = !json.enabled && !opts.yes;
  const neighbours = opts.neighbours !== false;
  if (!json.enabled) ui.intro("detour-experiments capture");

  const platform = (opts.platform === "android" ? "android" : "ios") as Platform;

  const survey = await assessCapture({
    config: projectConfig,
    platform,
    auth: config,
    ...(opts.scheme ? { scheme: opts.scheme } : {}),
    probeDevice: false,
    planOnly: true,
  });

  const selectable = [
    ...survey.knownKeys.experiments.map((key) => ({ label: key, value: key })),
    ...survey.knownKeys.flags.map((key) => ({ label: `${key} (flag)`, value: key })),
  ];

  const experimentKey =
    opts.id ??
    (selectable.length === 0
      ? undefined
      : await pickKey(ui, {
          command: "capture",
          canAsk,
          question: "Capture screens for which experiment or flag?",
          options: selectable,
        }));

  let choice: DriverChoice | null = null;
  const chooseDriver = async () => {
    choice = await (seams.resolveDriver ?? resolveDriver)({
      platform,
      deviceId: opts.device,
      ...(canAsk
        ? {
            askToDownload: () =>
              ui.confirm(
                "Argent is not installed. Download and run it with npx @swmansion/argent@latest for this capture?",
                { defaultYes: false }
              ),
          }
        : {}),
    });
    return choice.driver;
  };

  const assessment = await assessCapture({
    config: projectConfig,
    platform,
    ...(experimentKey ? { experimentKey } : {}),
    auth: config,
    ...(opts.scheme ? { scheme: opts.scheme } : {}),
    ...(neighbours ? {} : { hops: 0 }),
    ...(opts.planOnly
      ? { probeDevice: false, planOnly: true }
      : {
          driver: chooseDriver,
          ...(opts.device ? { deviceId: opts.device } : {}),
          ...(seams.metroStatus ? { metroStatusImpl: seams.metroStatus } : {}),
        }),
  });
  const resolved = choice as DriverChoice | null;
  const driverReport = resolved
    ? { name: resolved.driver?.name ?? null, argent: resolved.argent, device: assessment.device }
    : undefined;

  if (resolved && !json.enabled) {
    ui.note(formatDriver(resolved, assessment.device, platform, assessment.appName), "Driver");
  }

  if (!assessment.ok || !assessment.target || !assessment.plan) {
    const errors = assessment.blockers.filter((issue) => issue.level === "error");
    json.emit({
      ok: false,
      command: "capture",
      ...(experimentKey ? { experimentKey } : {}),
      ...(driverReport ? { driver: driverReport } : {}),
      blockers: assessment.blockers,
    });
    if (!json.enabled) {
      ui.note(
        formatIssues(errors.length > 0 ? errors : assessment.blockers),
        "Capture cannot run yet"
      );
      ui.outro("Nothing was captured.");
    }
    return { status: "blocked" };
  }

  const plan = assessment.plan;
  const targetKey = assessment.target.key;

  if (!json.enabled) {
    ui.note(formatPlan(assessment, neighbours), `Screen plan for ${targetKey}`);
    if (assessment.blockers.length > 0) {
      ui.note(formatIssues(assessment.blockers), "Warnings");
    }
  }

  if (opts.planOnly) {
    json.emit({
      ok: true,
      command: "capture",
      planOnly: true,
      experimentKey: targetKey,
      targetKind: assessment.targetKind,
      scheme: assessment.scheme,
      routes: assessment.routes,
      screens: assessment.screens,
      plan,
      blockers: assessment.blockers,
      cliCommand: assessment.command,
    });
    if (!json.enabled) ui.outro("Plan only — nothing was captured.");
    return { status: "planned" };
  }

  if (canAsk && process.stdin.isTTY && process.stdout.isTTY) {
    const noRealData = await ui.confirm(NO_REAL_DATA_CONFIRMATION, { defaultYes: false });
    if (!noRealData) {
      ui.outro("Nothing was captured. Capture only a device with development data.");
      return { status: "cancelled" };
    }
  }

  if (canAsk) {
    const proceed = await ui.confirm(
      `Capture these ${assessment.screens.length} screen(s) on the ${platform} device?`,
      { defaultYes: true }
    );
    if (!proceed) {
      ui.outro("Nothing was captured.");
      return { status: "cancelled" };
    }
  }
  const scheme = assessment.scheme!;
  const driver = resolved!.driver!;

  const params = await promptRouteParams(ui, plan.screens.map((screen) => screen.route), canAsk);

  /**
   * Interactive capture is a walkthrough: when the device gets stuck, say what
   * is wrong, let the developer fix it on the simulator, and carry on.
   */
  const onBlocked = async (blocker: CaptureBlocker): Promise<BlockedResolution> => {
    if (!canAsk) return "skip";

    ui.note(stuckMessage(blocker, platform, assessment.appName), `Stuck on ${blocker.route}`);

    if (blocker.reason === "auth") {
      const ready = await ui.confirm(
        "Sign in on the simulator, then continue. Ready to retry?",
        { defaultYes: true }
      );
      return ready ? "retry" : "skip";
    }

    return ui.select<BlockedResolution>(`How should ${blocker.route} be handled?`, [
      { label: "I navigated there myself — capture what is on screen", value: "capture-current" },
      { label: "Try the deep link again", value: "retry" },
      { label: "Leave this screen out", value: "skip" },
    ]);
  };

  const result = await runCapture({
    plan,
    driver,
    scheme,
    deviceName: assessment.device?.name ?? "unknown",
    routeParams: params,
    ...(seams.sleep ? { sleep: seams.sleep } : {}),
    hooks: {
      onBlocked,
      ...(json.enabled ? {} : { onProgress: (message: string) => ui.log(message) }),
    },
  });

  stageAssets(projectRoot, result.assets);
  writeStagedMap(projectRoot, result.map);
  writeStagedReport(projectRoot, result.map.experimentKey, {
    generatedAt: result.map.generatedAt,
    warnings: result.warnings,
    unlocated: result.unlocated,
  });

  let published: { uploaded: number; skipped: number } | null = null;
  if (result.complete && opts.publish !== false) {
    published = await publishScreenMap(result.map, result.assets, config);
  }

  const captured = capturedScreens(result.map.screens);
  json.emit({
    ok: result.complete,
    command: "capture",
    experimentKey: targetKey,
    ...(driverReport ? { driver: driverReport } : {}),
    screens: result.map.screens.length,
    capturedScreens: captured,
    shots: result.assets.size,
    blockers: result.blockers,
    warnings: result.warnings,
    unlocated: result.unlocated,
    published,
  });

  if (!json.enabled) {
    if (result.warnings.length > 0 || result.unlocated.length > 0) {
      ui.note(formatCaptureWarnings(result.warnings, result.unlocated), "Capture warnings");
    }
    if (!result.complete) {
      const lines = result.blockers.map((blocker) => `${blocker.route} — ${blocker.message}`);
      const missing = result.map.screens
        .filter((screen) => screen.shots.length === 0)
        .map((screen) => screen.route);
      ui.note(
        [
          ...lines,
          ...(missing.length > 0 ? [`No screenshot for: ${missing.join(", ")}`] : []),
          "",
          "Nothing was uploaded. Fix the above and run the command again.",
        ].join("\n"),
        "Capture incomplete"
      );
      ui.outro(`Captured ${captured} of ${result.map.screens.length} screens.`);
    } else if (published === null) {
      ui.outro(
        `Captured ${result.map.screens.length} screens to ${EXPERIMENTS_DIR}/screens. Nothing was uploaded (--no-publish).`
      );
    } else {
      ui.outro(
        `Published ${result.map.screens.length} screens (${published.uploaded} new images). ${await experimentPageUrl(targetKey, config, { kind: assessment.target.kind })}`
      );
    }
  }
  if (!result.complete) return { status: "incomplete" };
  return { status: published === null ? "staged" : "published" };
}
