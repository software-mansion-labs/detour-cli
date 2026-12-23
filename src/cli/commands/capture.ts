import { EXPERIMENTS_DIR } from "../../config";
import type { ProjectConfig } from "../domain/config";
import { authFor } from "../domain/credentials";
import {
  assessCapture,
  openInAlert,
  parseParamFlags,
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
import { experimentPageUrl, homePageUrl } from "../domain/dashboard";
import { stageAssets, writeStagedMap, writeStagedReport } from "../domain/staged-screens";
import type { CliUI } from "../ui/contract";
import { pickKey } from "../ui/pick-key";
import { createJsonEmitter } from "../util/json-output";

function formatIssues(issues: CaptureIssue[]): string {
  return issues.map((issue) => `${issue.message}\n  Fix: ${issue.fix}`).join("\n\n");
}

/** Placeholder wording. DET-361 replaces it with the text of point 4.3 of the terms addendum. */
const NO_REAL_DATA_CONFIRMATION =
  "Is the app on this device free of real user data, with development data only?";

/** What capture is about to do, before it does it. */
function formatPlan(assessment: CaptureAssessment, neighbours: boolean): string {
  const app = assessment.targetKind === "app";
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
      .map((e) => (app ? `${e.key}${e.kind === "flag" ? " (flag)" : ""}` : `${e.key} [${e.variants.join("/")}]`))
      .join(", ");
    if (variants) lines.push(`    ${app ? "hosts" : "variants"} ${variants}`);
    if (screen.triggerCount > 0) {
      lines.push(`    ${screen.triggerCount} trigger${screen.triggerCount === 1 ? "" : "s"}`);
    }
    lines.push("");
  }

  if (app) {
    lines.push(
      "* = screen an experiment or flag changes. Each screen gets one screenshot, with every experiment at A and every flag at its default."
    );
    return lines.join("\n");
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
 * `known` plus a value for each other dynamic segment of `routes`, asked at the prompt; a blank answer
 * leaves that screen to be walked to by hand. A run that cannot ask (`--yes`, `--json`) adds none.
 */
export async function promptRouteParams(
  ui: CliUI,
  routes: string[],
  canAsk: boolean,
  known: Record<string, Record<string, string>> = {}
): Promise<Record<string, Record<string, string>>> {
  const params: Record<string, Record<string, string>> = {};
  for (const route of routes) {
    const values: Record<string, string> = { ...known[route] };
    for (const name of routeParams(route)) {
      if (!canAsk || values[name] !== undefined) continue;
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
  /** Every screen of the App (`--app`) instead of one key's. */
  app?: boolean;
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
  /** `--param` values: `name=value`, or `/route:name=value` for one route. */
  params?: string[];
};

/** Seams, so tests need neither Argent, a simulator nor Metro. */
export type CaptureSeams = {
  resolveDriver?: typeof resolveDriver;
  metroStatus?: () => Promise<MetroStatus>;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * `planOnly` prints the plan without touching a device. The driver is resolved once, when nothing else
 * blocks. An incomplete capture of a key is never published; one of the whole App is, less what it missed.
 */
export async function runCaptureCommand(
  ui: CliUI,
  projectConfig: ProjectConfig,
  opts: CaptureOptions,
  seams: CaptureSeams = {}
): Promise<{ status: CaptureStatus }> {
  const app = Boolean(opts.app);
  if (app && opts.id) {
    throw new Error(`--app captures every screen of the app, so it takes no key. Drop --app to capture ${opts.id} only.`);
  }
  if (app && opts.neighbours === false) {
    throw new Error("--no-neighbours limits a capture to one key's screens; --app captures every screen.");
  }
  const supplied = parseParamFlags(opts.params ?? []);
  const config = authFor(projectConfig);
  const projectRoot = projectConfig.dir;
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const canAsk = !json.enabled && !opts.yes;
  const neighbours = opts.neighbours !== false;
  if (!json.enabled) ui.intro("detour capture");

  const platform = (opts.platform === "android" ? "android" : "ios") as Platform;

  const experimentKey = app ? undefined : (opts.id ?? (await askForKey(ui, projectConfig, platform, opts.scheme, canAsk)));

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
    ...(app ? { app } : {}),
    auth: config,
    ...(opts.scheme ? { scheme: opts.scheme } : {}),
    ...(neighbours ? {} : { hops: 0 }),
    ...supplied,
    ...(opts.device ? { deviceId: opts.device } : {}),
    ...(opts.publish === false ? { publish: false } : {}),
    ...(opts.planOnly
      ? { probeDevice: false, planOnly: true }
      : {
          driver: chooseDriver,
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
      ...(app ? { app } : {}),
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
  const subject = app ? { app } : { experimentKey: targetKey };

  if (!json.enabled) {
    ui.note(formatPlan(assessment, neighbours), `Screen plan for ${app ? "the whole app" : targetKey}`);
    if (assessment.blockers.length > 0) {
      ui.note(formatIssues(assessment.blockers), "Warnings");
    }
  }

  if (opts.planOnly) {
    json.emit({
      ok: true,
      command: "capture",
      planOnly: true,
      ...subject,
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

  const params = await promptRouteParams(
    ui,
    plan.screens.map((screen) => screen.route),
    canAsk,
    assessment.routeParams
  );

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

    if (blocker.reason === "dev-launcher" || blocker.reason === "not-loaded") {
      const ready = await ui.confirm("Has the app loaded on the device? Ready to retry?", { defaultYes: true });
      return ready ? "retry" : "skip";
    }

    if (blocker.reason === "app-error") {
      const ready = await ui.confirm("Is the error fixed and the app back on screen? Ready to retry?", { defaultYes: true });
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

  const total = result.map.screens.length;
  const captured = capturedScreens(result.map.screens);
  const publishable = app ? captured > 0 : result.complete;

  let published: { uploaded: number; skipped: number } | null = null;
  if (publishable && opts.publish !== false) {
    published = await publishScreenMap(result.map, result.assets, config);
  }

  json.emit({
    ok: publishable,
    command: "capture",
    ...subject,
    ...(driverReport ? { driver: driverReport } : {}),
    screens: total,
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
    const missed = [
      ...result.blockers.map((blocker) => `${blocker.route} — ${blocker.message}`),
      ...missingShots(result.map.screens),
    ];
    const count = captured === total ? `${total}` : `${captured} of ${total}`;
    if (!publishable) {
      ui.note([...missed, "", "Nothing was uploaded. Fix the above and run the command again."].join("\n"), "Capture incomplete");
      ui.outro(`Captured ${captured} of ${total} screens.`);
    } else {
      if (missed.length > 0) {
        ui.note(
          [...missed, "", "These screens are on the map without a screenshot. Run the command again to add them."].join("\n"),
          "Left out"
        );
      }
      if (published === null) {
        ui.outro(`Captured ${count} screens to ${EXPERIMENTS_DIR}/screens. Nothing was uploaded (--no-publish).`);
      } else {
        const page =
          assessment.target.kind === "app"
            ? await homePageUrl(config)
            : await experimentPageUrl(targetKey, config, { kind: assessment.target.kind });
        ui.outro(`Published ${count} screens (${published.uploaded} new images). ${page}`);
      }
    }
  }
  if (!publishable) return { status: "incomplete" };
  return { status: published === null ? "staged" : "published" };
}

function missingShots(screens: Array<{ route: string; shots: unknown[] }>): string[] {
  const missing = screens.filter((screen) => screen.shots.length === 0).map((screen) => screen.route);
  return missing.length > 0 ? [`No screenshot for: ${missing.join(", ")}`] : [];
}

/** The key to capture, picked from the registry's and the dashboard's; undefined when there is none. */
async function askForKey(
  ui: CliUI,
  projectConfig: ProjectConfig,
  platform: Platform,
  scheme: string | undefined,
  canAsk: boolean
): Promise<string | undefined> {
  const survey = await assessCapture({
    config: projectConfig,
    platform,
    auth: authFor(projectConfig),
    ...(scheme ? { scheme } : {}),
    probeDevice: false,
    planOnly: true,
  });

  const selectable = [
    ...survey.knownKeys.experiments.map((key) => ({ label: key, value: key })),
    ...survey.knownKeys.flags.map((key) => ({ label: `${key} (flag)`, value: key })),
  ];
  if (selectable.length === 0) return undefined;
  return pickKey(ui, {
    command: "capture",
    canAsk,
    question: "Capture screens for which experiment or flag?",
    options: selectable,
  });
}
