import type { ScreenPlan, ScreenPlanScreen } from "../cli/domain/screen-graph";
import type { VariantLetter } from "../types/screen-map";
import {
  APP_MAP_KEY,
  SCREEN_MAP_VERSION,
  type Rect,
  type ScreenMap,
  type ScreenMapNode,
  type ScreenShot,
} from "../types/screen-map";
import { resolveAnchors, triggerTestId } from "./anchors";
import type { DeviceDriver, UiElement } from "./device";
import { downscalePng, isPng, pngSize, sha256 } from "./png";

type BlockerReason = "auth" | "missing-params" | "unreachable" | "dev-launcher" | "not-loaded" | "app-error";

export type CaptureBlocker = {
  route: string;
  reason: BlockerReason;
  message: string;
};

/**
 * How the caller wants an interruption handled. A terminal can walk the
 * developer through it and retry; the MCP server can only report back.
 */
export type BlockedResolution = "retry" | "capture-current" | "skip";

type CaptureHooks = {
  onBlocked?: (blocker: CaptureBlocker) => Promise<BlockedResolution>;
  onProgress?: (message: string) => void;
};

type CaptureOptions = {
  plan: ScreenPlan;
  driver: DeviceDriver;
  scheme: string;
  deviceName: string;
  /** Real values for dynamic segments, e.g. { "/playlist/[playlist]": { playlist: "37i9" } }. */
  routeParams?: Record<string, Record<string, string>>;
  settleMs?: number;
  maxSettleMs?: number;
  now?: () => string;
  sleep?: (ms: number) => Promise<void>;
  hooks?: CaptureHooks;
  maxAttemptsPerScreen?: number;
};

export type UnlocatedTrigger = {
  id: string;
  metric: string;
  anchor?: string;
  sourceFile: string;
  line: number;
  hint: string;
};

/** Non-automatic triggers, unknown ones included, that got a box in none of a screen's shots. */
export type UnlocatedScreen = { route: string; triggers: UnlocatedTrigger[] };

type CaptureResult = {
  map: ScreenMap;
  assets: Map<string, Buffer>;
  blockers: CaptureBlocker[];
  /** Worth telling the developer, never a reason to hold back publishing. */
  warnings: string[];
  unlocated: UnlocatedScreen[];
  /** Every screen produced at least one shot, so the map is worth publishing. */
  complete: boolean;
};

const DEFAULT_SETTLE_MS = 250;
const DEFAULT_MAX_SETTLE_MS = 6_000;
const DEFAULT_ATTEMPTS = 3;
/** How long a development loading banner may stay before the screen counts as not loaded: 60 × 2 s. */
const LOADING_POLLS = 60;
const LOADING_POLL_MS = 2_000;
/** Taps a system alert gets before it counts as stuck, and close taps the dev banners of one screen get. */
const CONFIRM_TAPS = 3;
const BANNER_TAPS = 4;
/** Fewer named elements than this say too little to tell two screens apart. */
const MIN_SIGNATURE_ELEMENTS = 3;
/** How far, as a fraction of the screen, a box may move between two trees and still count as settled. */
const STABLE_DELTA = 0.01;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function fillRouteParams(
  route: string,
  params: Record<string, string> | undefined
): string | null {
  const segments = route.split("/").filter(Boolean);
  const filled: string[] = [];
  for (const segment of segments) {
    if (!segment.startsWith("[")) {
      filled.push(segment);
      continue;
    }
    const name = segment.replace(/^\[\.\.\./, "").replace(/^\[/, "").replace(/\]$/, "");
    const value = params?.[name];
    if (value === undefined || value === "") return null;
    filled.push(encodeURIComponent(value));
  }
  return `/${filled.join("/")}`;
}

export function buildCaptureUrl(options: {
  scheme: string;
  route: string;
  params?: Record<string, string>;
  force?: Record<string, VariantLetter>;
}): string | null {
  const path = fillRouteParams(options.route, options.params);
  if (path === null) return null;

  const query = new URLSearchParams();
  for (const [key, variant] of Object.entries(options.force ?? {})) {
    query.append("detour_experiments_force", `${key}:${variant}`);
  }
  const suffix = query.toString();
  return `${options.scheme}://${path.replace(/^\//, "")}${suffix ? `?${suffix}` : ""}`;
}

const CONFIRM_LABELS = new Set(["open", "allow", "continue", "ok"]);
const DISMISS_LABEL = /^(cancel|don[’']t allow|not now|deny)$/i;

/** A system alert pairs its confirm button with one that declines; an app's lone "OK" is not one. */
export function hasDismissButton(elements: UiElement[]): boolean {
  return elements.some((element) => DISMISS_LABEL.test((element.label ?? "").trim()));
}

/**
 * iOS confirms a custom-scheme deep link with an alert that swallows the navigation.
 * The match must be small: a full-width banner using the same word is not a confirm button.
 */
export function findConfirmButton(elements: UiElement[]): UiElement | null {
  const candidates = elements.filter((element) =>
    CONFIRM_LABELS.has((element.label ?? "").trim().toLowerCase())
  );
  return (
    candidates
      .filter((element) => element.frame.width < 0.6 && element.frame.height < 0.15)
      .sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height)[0] ?? null
  );
}

function textOf(element: UiElement): string {
  return `${element.label ?? ""} ${element.text ?? ""}`;
}

/** React Native's LogBox banner: a wide, short strip at the foot of the screen, labelled "!" or a count. */
export function isDevBanner(element: UiElement): boolean {
  const { y, width, height } = element.frame;
  return /^(!|\d+), /.test(element.label ?? "") && width >= 0.9 && height <= 0.08 && y >= 0.7;
}

/** A control that signs in, such as "Sign in" or "Log in with Google": not a sentence that mentions it. */
const AUTH_CONTROL =
  /^((log ?in|sign ?in|sign ?up|authori[sz]e)( (with|to|or|for|using|via|now|here)\b.*)?|continue with .+)$/i;
const SIGN_IN_NAME = "(phone( number)?|e-?mail( address)?|username)";
/** A field that takes one of several names, such as "Phone or email": only a sign-in form asks that. */
const SIGN_IN_FIELD = new RegExp(`^${SIGN_IN_NAME}(,? (or )?${SIGN_IN_NAME})+$`, "i");

function isSignInField(element: UiElement): boolean {
  return /field|edittext/i.test(element.role ?? "") && SIGN_IN_FIELD.test((element.label ?? "").trim());
}

/**
 * A sign-in wall means every later screenshot would just be the sign-in wall. Dev banners are left out:
 * their text quotes route names such as "SignIn".
 */
export function looksLikeAuthWall(elements: UiElement[]): boolean {
  return elements
    .filter((element) => !isDevBanner(element))
    .some(
      (element) =>
        AUTH_CONTROL.test((element.label ?? "").trim()) ||
        AUTH_CONTROL.test((element.text ?? "").trim()) ||
        isSignInField(element)
    );
}

const LOADING_PATTERN = /^(bundling|downloading|refreshing|loading from)\b[^\n]*(…|\.{3})$/i;

/** The development loading banner across the top ("Bundling 38%…"): the bundle is not on screen yet. */
export function looksLikeBundleLoading(elements: UiElement[]): boolean {
  return elements.some(
    (element) =>
      LOADING_PATTERN.test((element.label ?? element.text ?? "").trim()) &&
      element.frame.width >= 0.8 &&
      element.frame.y + element.frame.height <= 0.2
  );
}

/** React Native's red error screen, or LogBox's full-screen error: Dismiss beside Reload or Minimize. */
export function looksLikeErrorScreen(elements: UiElement[]): boolean {
  const labels = elements.map((element) => (element.label ?? "").trim().toLowerCase());
  return (
    elements.some((element) => element.testId?.startsWith("redbox-")) ||
    (labels.includes("dismiss (esc)") && labels.includes("reload (⌘r)")) ||
    (labels.includes("dismiss") && labels.includes("minimize"))
  );
}

const UNHANDLED_LINK = "was not handled by any navigator";

/** The labels of React Navigation's "not handled" warnings on screen; LogBox recounts one that repeats. */
export function unhandledWarnings(elements: UiElement[]): Set<string> {
  return new Set(elements.map((element) => element.label ?? "").filter((label) => label.includes(UNHANDLED_LINK)));
}

/**
 * React Navigation's development warning that no navigator handled the link to `path`. A warning in
 * `stale` was on screen before the link opened, so it says nothing about this link.
 */
export function linkRejected(elements: UiElement[], path: string, stale: ReadonlySet<string> = new Set()): boolean {
  return elements.some((element) => {
    const text = textOf(element);
    return (
      !stale.has(element.label ?? "") &&
      text.includes(UNHANDLED_LINK) &&
      (text.includes(`"path":"${path}"`) || text.includes(`"path":"${path}?`))
    );
  });
}

/**
 * What a screen says, without frames or dev banners: two routes with the same signature show the same
 * screen, animated or not. Empty when the tree names too little to tell.
 */
export function screenSignature(elements: UiElement[]): string {
  const named = elements
    .filter((element) => !isDevBanner(element))
    .map((element) => [element.label ?? "", element.text ?? "", element.testId ?? ""])
    .filter((parts) => parts.some((part) => part !== ""));
  return named.length < MIN_SIGNATURE_ELEMENTS ? "" : named.map((parts) => parts.join("\u0001")).sort().join("\u0002");
}

/** Where LogBox draws a banner's close button: centred in a square at its right end. */
function bannerClose(banner: UiElement, screenAspect: number): { x: number; y: number } {
  const { x, y, width, height } = banner.frame;
  return { x: x + width - (height / screenAspect) / 2, y: y + height / 2 };
}

const DEV_LAUNCHER_TEXTS = [/development servers/i, /enter url manually/i];

/** The Expo development launcher: a development build that has not loaded the app's bundle yet. */
export function looksLikeDevLauncher(elements: UiElement[]): boolean {
  const texts = elements.map((element) => `${element.label ?? ""} ${element.text ?? ""}`);
  return DEV_LAUNCHER_TEXTS.every((pattern) => texts.some((text) => pattern.test(text)));
}

const SIGN_IN_SEGMENT = /^(log-?in|sign-?in|sign-?up|register|auth)$/i;

/** A route named for sign-in, by its path or its `(group)`, shows a sign-in screen by design, not a wall. */
export function isSignInRoute(screen: Pick<ScreenPlanScreen, "sourceFile">): boolean {
  return screen.sourceFile
    .replace(/\.[a-z]+$/i, "")
    .split("/")
    .some((segment) => SIGN_IN_SEGMENT.test(segment.replace(/^\(|\)$/g, "")));
}

/** Shoot once two consecutive frames are identical. */
async function pixelStable(
  driver: DeviceDriver,
  settleMs: number,
  maxSettleMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<Buffer> {
  let previous = await driver.screenshot();
  const deadline = Date.now() + maxSettleMs;
  while (Date.now() < deadline) {
    await sleep(settleMs);
    const current = await driver.screenshot();
    if (current.equals(previous)) return current;
    previous = current;
  }
  return previous;
}

/** Prefers the driver's own idle signal, and falls back to comparing pixels. */
async function settle(
  driver: DeviceDriver,
  settleMs: number,
  maxSettleMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<Buffer> {
  if (driver.awaitIdle) {
    await driver.awaitIdle(maxSettleMs);
    return driver.screenshot();
  }
  return pixelStable(driver, settleMs, maxSettleMs, sleep);
}

function sameBox(a: Rect | undefined, b: Rect | undefined): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= STABLE_DELTA &&
    Math.abs(a.y - b.y) <= STABLE_DELTA &&
    Math.abs(a.w - b.w) <= STABLE_DELTA &&
    Math.abs(a.h - b.h) <= STABLE_DELTA
  );
}

/** Boxes on which the trees either side of a screenshot agree: they did not move while it was taken. */
export function stableAnchors(
  before: Record<string, Rect>,
  after: Record<string, Rect>
): { anchors: Record<string, Rect>; allStable: boolean } {
  const anchors: Record<string, Rect> = {};
  let allStable = true;
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (sameBox(before[id], after[id])) anchors[id] = after[id]!;
    else allStable = false;
  }
  return { anchors, allStable };
}

function anchorHint(trigger: { metric: string; anchor?: string }): string {
  const args =
    trigger.anchor === undefined
      ? JSON.stringify(trigger.metric)
      : `${JSON.stringify(trigger.metric)}, ${JSON.stringify(trigger.anchor)}`;
  return `add {...triggerAnchorProps(${args})} to the element that fires it`;
}

/**
 * A trigger in a variant file is boxed and judged only in shots showing that arm of its experiment.
 * Without a known owner, any experiment on that arm counts.
 */
function rendersIn(
  trigger: ScreenPlanScreen["triggers"][number],
  shot: Pick<ScreenShot, "focusVariant" | "pinned">,
  focusKey: string
): boolean {
  if (trigger.variant === undefined) return true;
  const arms: Record<string, VariantLetter> = { ...shot.pinned, [focusKey]: shot.focusVariant };
  if (trigger.variantOf !== undefined) return arms[trigger.variantOf] === trigger.variant;
  return Object.values(arms).includes(trigger.variant);
}

/**
 * Non-automatic triggers, unknown ones included, are anchored: each one that no shot rendering it boxed
 * is listed as unlocated.
 */
function unlocatedIn(
  screen: ScreenPlanScreen,
  shots: ScreenShot[],
  focusKey: string
): UnlocatedTrigger[] {
  return screen.triggers
    .filter((trigger) => trigger.emission !== "automatic")
    .filter((trigger) => {
      const expected = shots.filter((shot) => rendersIn(trigger, shot, focusKey));
      return expected.length > 0 && !expected.some((shot) => shot.anchors[trigger.id]);
    })
    .map((trigger) => ({
      id: trigger.id,
      metric: trigger.metric,
      ...(trigger.anchor === undefined ? {} : { anchor: trigger.anchor }),
      sourceFile: trigger.sourceFile,
      line: trigger.line,
      hint: anchorHint(trigger),
    }));
}

function shotFor(
  bytes: Buffer,
  focusVariant: VariantLetter,
  pinned: Record<string, VariantLetter>,
  anchors: Record<string, Rect>
): ScreenShot {
  const { width, height } = pngSize(bytes);
  return { hash: sha256(bytes), width, height, focusVariant, pinned, anchors };
}

/**
 * The first two variants whose shots are the same frame, or null when every shot differs. Twins are a
 * warning, not a blocker: variants may differ in logic only, and no resolution could make them differ.
 */
function identicalVariants(shots: ScreenShot[]): [VariantLetter, VariantLetter] | null {
  const byHash = new Map<string, VariantLetter>();
  for (const shot of shots) {
    const first = byHash.get(shot.hash);
    if (first !== undefined) return [first, shot.focusVariant];
    byHash.set(shot.hash, shot.focusVariant);
  }
  return null;
}

export function identicalVariantsWarning(route: string, key: string, [first, second]: [VariantLetter, VariantLetter]): string {
  return (
    `${route} looks identical for variants ${first} and ${second} of ${key}. The likely cause is a release build, ` +
    "which cannot force variants: check that this is a development build. " +
    "Fine if the difference is logic, not visuals, or shows on another screen."
  );
}

/** Every variant of the experiment on a screen that hosts it; one shot at A on any other screen. */
export function variantsToCapture(screen: ScreenPlanScreen, experimentKey: string): VariantLetter[] {
  const hosted = screen.experiments.find((item) => item.key === experimentKey);
  return hosted ? hosted.variants : ["A"];
}

/**
 * Pins the other experiments and flags on the screen so only the focused one varies. A flag pins to
 * its declared default, not "A": forcing every flag off can blank the screen being photographed.
 */
function pinnedFor(screen: ScreenPlanScreen, experimentKey: string): Record<string, VariantLetter> {
  const pinned: Record<string, VariantLetter> = {};
  for (const item of screen.experiments) {
    if (item.key === experimentKey) continue;
    pinned[item.key] = item.defaultVariant ?? "A";
  }
  return pinned;
}

/** What a shot's deep link forces: the pins and, except in a plan of the whole App, the focused variant. */
export function forcedVariants(
  screen: ScreenPlanScreen,
  experimentKey: string,
  variant: VariantLetter
): Record<string, VariantLetter> {
  const pinned = pinnedFor(screen, experimentKey);
  return experimentKey === APP_MAP_KEY ? pinned : { ...pinned, [experimentKey]: variant };
}

/**
 * The map carries each trigger's `variant`, which the board needs per shot, but never the plan-only
 * `defaultVariant`. A development launcher or an unloaded bundle ends the run: no later link would open.
 */
export async function runCapture(options: CaptureOptions): Promise<CaptureResult> {
  const {
    plan,
    driver,
    scheme,
    deviceName,
    routeParams = {},
    settleMs = DEFAULT_SETTLE_MS,
    maxSettleMs = DEFAULT_MAX_SETTLE_MS,
    now = () => new Date().toISOString(),
    sleep = wait,
    hooks = {},
    maxAttemptsPerScreen = DEFAULT_ATTEMPTS,
  } = options;

  const assets = new Map<string, Buffer>();
  const blockers: CaptureBlocker[] = [];
  const screens: ScreenMapNode[] = [];

  await driver.freezeStatusBar?.();
  let previousFinal: Buffer | null = null;
  let launcherLeft = false;
  let bannersWarned = false;
  let staleWarnings = new Set<string>();
  const keptScreens: Array<{ route: string; signature: string }> = [];
  const stuckBanners = new Set<string>();

  const warnings: string[] = [];
  const unlocated: UnlocatedScreen[] = [];
  const readTree = driver.elements?.bind(driver);
  if (!readTree) {
    warnings.push(`no element tree (driver: ${driver.name}) — event boxes skipped`);
  }

  type Shot = { raw: Buffer; before: UiElement[]; after: UiElement[] };
  type Grabbed = { raw: Buffer; elements: UiElement[]; anchors: Record<string, Rect>; bannersLeft: boolean };

  /**
   * Reads the tree on both sides of the screenshot, so a layout that shifts in between shows up as
   * two trees that disagree. On the pixel path a shot equal to the settled frame needs no second read.
   */
  const shoot = async (): Promise<Shot> => {
    if (!readTree) {
      return { raw: await settle(driver, settleMs, maxSettleMs, sleep), before: [], after: [] };
    }
    if (!driver.awaitIdle) {
      const settled = await pixelStable(driver, settleMs, maxSettleMs, sleep);
      const tree = await readTree();
      const raw = await driver.screenshot();
      if (raw.equals(settled)) return { raw, before: tree, after: tree };
      return { raw, before: tree, after: await readTree() };
    }
    await driver.awaitIdle(maxSettleMs);
    const before = await readTree();
    const raw = await driver.screenshot();
    const after = await readTree();
    return { raw, before, after };
  };

  /**
   * What the link put on screen, once the loading banner is gone and the deep-link alert is tapped away,
   * in whichever order they come. A confirm button with no declining twin is tapped once, never refused.
   */
  const arrive = async (): Promise<{ shot: Shot; alertLeft: boolean }> => {
    let shot = await shoot();
    let polls = 0;
    let taps = 0;
    for (;;) {
      if (looksLikeBundleLoading(shot.after)) {
        if (polls === LOADING_POLLS) return { shot, alertLeft: false };
        if (polls === 0) hooks.onProgress?.("Waiting for the app's bundle to load…");
        polls += 1;
        await sleep(LOADING_POLL_MS);
        shot = await shoot();
        continue;
      }
      const tree = [shot.before, shot.after].find((elements) => findConfirmButton(elements) !== null);
      const confirm = tree ? findConfirmButton(tree) : null;
      if (!tree || !confirm || !driver.tap) return { shot, alertLeft: false };
      const system = hasDismissButton(tree);
      if (taps > 0 && !system) return { shot, alertLeft: false };
      if (taps === CONFIRM_TAPS) return { shot, alertLeft: true };
      if (taps === 0) hooks.onProgress?.("Dismissing the system deep-link confirmation…");
      taps += 1;
      await driver.tap(
        confirm.frame.x + confirm.frame.width / 2,
        confirm.frame.y + confirm.frame.height / 2
      );
      shot = await shoot();
    }
  };

  /** A banner the close tap has not been tried on: one that stayed after its tap is not tapped again. */
  const closable = (elements: UiElement[]) =>
    elements.find((element) => isDevBanner(element) && !stuckBanners.has(element.label ?? ""));

  /**
   * The shot that is kept: LogBox's banners are tapped away first, so they are never photographed.
   * A layout that moved gets one retake; whatever still moves is left without a box.
   */
  const grab = async (arrived: Shot, triggers: ScreenPlanScreen["triggers"]): Promise<Grabbed> => {
    let shot = arrived;
    let banner = closable(shot.after);
    if (banner && driver.tap && readTree && isPng(shot.raw)) {
      hooks.onProgress?.("Dismissing React Native's warning banners…");
      const { width, height } = pngSize(shot.raw);
      for (let taps = 0; banner && taps < BANNER_TAPS; taps += 1) {
        const label = banner.label ?? "";
        const close = bannerClose(banner, width / height);
        await driver.tap(close.x, close.y);
        await sleep(settleMs);
        let tree = await readTree();
        if (tree.some((element) => element.label === label)) {
          await sleep(settleMs);
          tree = await readTree();
        }
        if (tree.some((element) => element.label === label)) stuckBanners.add(label);
        banner = closable(tree);
      }
      shot = await shoot();
    }
    const bannersLeft = shot.after.some(isDevBanner);

    const boxes = (current: Shot) =>
      stableAnchors(resolveAnchors(triggers, current.before), resolveAnchors(triggers, current.after));

    const first = boxes(shot);
    let anchors = first.anchors;
    const allStable = first.allStable;
    if (!allStable) {
      hooks.onProgress?.("The layout moved while shooting; settling and retaking once…");
      shot = await shoot();
      ({ anchors } = boxes(shot));
    }
    return { raw: shot.raw, elements: shot.after, anchors, bannersLeft };
  };

  const keep = async (
    result: Grabbed,
    screen: ScreenPlanScreen,
    variant: VariantLetter,
    pinned: Record<string, VariantLetter>,
    shots: ScreenShot[]
  ): Promise<void> => {
    const bytes = await downscalePng(result.raw);
    const shot = shotFor(bytes, variant, pinned, result.anchors);
    assets.set(shot.hash, bytes);
    shots.push(shot);
    previousFinal = result.raw;
    keptScreens.push({ route: screen.route, signature: screenSignature(result.elements) });
    if (result.bannersLeft && !bannersWarned) {
      bannersWarned = true;
      warnings.push(
        "React Native's warning banners are in some shots: capture could not dismiss them. " +
          "Call LogBox.ignoreAllLogs() in development to hide them, then run capture again."
      );
    }

    if (readTree) {
      const missing = unlocatedIn(screen, [shot], plan.experimentKey);
      if (missing.length > 0) {
        hooks.onProgress?.(
          `${screen.route} (${variant}): no box for ${missing.map((trigger) => trigger.metric).join(", ")}`
        );
      }
    }
  };

  try {
    if (readTree) staleWarnings = unhandledWarnings(await readTree());
    for (const screen of plan.screens) {
      const shots: ScreenShot[] = [];
      const pinned = pinnedFor(screen, plan.experimentKey);
      let status: ScreenMapNode["status"] = "captured";
      let abandoned = false;

      for (const variant of variantsToCapture(screen, plan.experimentKey)) {
        if (abandoned) break;
        const onScreen = screen.triggers.filter((trigger) =>
          rendersIn(trigger, { focusVariant: variant, pinned }, plan.experimentKey)
        );

        const shotsBefore = shots.length;
        let lastBlocker: CaptureBlocker | null = null;
        for (let attempt = 0; attempt < maxAttemptsPerScreen; attempt += 1) {
          const params = routeParams[screen.route];
          const url = buildCaptureUrl({
            scheme,
            route: screen.route,
            ...(params ? { params } : {}),
            force: forcedVariants(screen, plan.experimentKey, variant),
          });

          let blocker: CaptureBlocker | null = null;
          let captured: Grabbed | null = null;

          if (launcherLeft) {
            status = "unreachable";
            abandoned = true;
            break;
          }

          if (url === null) {
            blocker = {
              route: screen.route,
              reason: "missing-params",
              message: `${screen.route} has a dynamic segment with no value, so it cannot be deep-linked.`,
            };
          } else {
            hooks.onProgress?.(`Opening ${screen.route} (variant ${variant})…`);
            await driver.openUrl(url);
            const { shot, alertLeft } = await arrive();
            const result = { raw: shot.raw, elements: shot.after };
            const path = fillRouteParams(screen.route, params) ?? screen.route;
            const rejected = linkRejected(result.elements, path, staleWarnings);
            staleWarnings = unhandledWarnings(result.elements);
            const signature = screenSignature(result.elements);
            const twins =
              shots.length === 0 && signature !== ""
                ? keptScreens.filter((kept) => kept.route !== screen.route && kept.signature === signature)
                : [];

            if (!isPng(result.raw)) {
              blocker = {
                route: screen.route,
                reason: "unreachable",
                message: `${screen.route} did not return a usable screenshot.`,
              };
            } else if (looksLikeDevLauncher(result.elements)) {
              blocker = {
                route: screen.route,
                reason: "dev-launcher",
                message:
                  "The device shows the Expo development launcher, not the app. Pick the development server there so the app loads, then run capture again.",
              };
            } else if (looksLikeBundleLoading(result.elements)) {
              blocker = {
                route: screen.route,
                reason: "not-loaded",
                message: `${screen.route} was still loading the app's bundle after ${(LOADING_POLLS * LOADING_POLL_MS) / 1000} s. Wait for the bundle to finish, then run capture again.`,
              };
            } else if (looksLikeErrorScreen(result.elements)) {
              blocker = {
                route: screen.route,
                reason: "app-error",
                message: `${screen.route} shows React Native's error screen, not the app. Fix the error it names, then run capture again.`,
              };
            } else if (alertLeft) {
              blocker = {
                route: screen.route,
                reason: "unreachable",
                message: `A system alert stayed over ${screen.route} after ${CONFIRM_TAPS} taps.`,
              };
            } else if (rejected) {
              blocker = {
                route: screen.route,
                reason: "unreachable",
                message: `The app has no screen for ${path} in its current state: no navigator handled the link.`,
              };
            } else if (!isSignInRoute(screen) && looksLikeAuthWall(result.elements)) {
              blocker = {
                route: screen.route,
                reason: "auth",
                message: `${screen.route} is showing a sign-in screen.`,
              };
            } else if (
              shots.length === 0 &&
              previousFinal !== null &&
              result.raw.equals(previousFinal)
            ) {
              blocker = {
                route: screen.route,
                reason: "unreachable",
                message: `Opening ${screen.route} did not change what is on screen.`,
              };
            } else if (twins.length > 1) {
              blocker = {
                route: screen.route,
                reason: "unreachable",
                message: `Opening ${screen.route} showed the same screen as ${twins.map((kept) => kept.route).join(" and ")}, so the link most likely did not open ${screen.route}.`,
              };
            } else {
              const twin = twins[0];
              if (twin) {
                warnings.push(
                  `${screen.route} shows the same screen as ${twin.route}. Fine if both routes are meant to show it; otherwise the link did not open ${screen.route}.`
                );
              }
              captured = await grab(shot, onScreen);
              staleWarnings = unhandledWarnings(captured.elements);
            }
          }

          if (captured) {
            await keep(captured, screen, variant, pinned, shots);
            break;
          }

          lastBlocker = blocker;
          const resolution = hooks.onBlocked ? await hooks.onBlocked(blocker!) : "skip";

          if (resolution === "retry") continue;

          if (resolution === "capture-current") {
            const result = await grab((await arrive()).shot, onScreen);
            staleWarnings = unhandledWarnings(result.elements);
            if (isPng(result.raw)) {
              await keep(result, screen, variant, pinned, shots);
              status = "manual";
            }
            break;
          }

          blockers.push(blocker!);
          status = blocker!.reason === "missing-params" ? "manual" : "unreachable";
          launcherLeft = blocker!.reason === "dev-launcher" || blocker!.reason === "not-loaded";
          abandoned = true;
          break;
        }

        if (!abandoned && shots.length === shotsBefore && lastBlocker) {
          blockers.push({
            ...lastBlocker,
            message: `${lastBlocker.message} Variant ${variant} has no screenshot after ${maxAttemptsPerScreen} attempts.`,
          });
          status = "unreachable";
          launcherLeft = lastBlocker.reason === "dev-launcher" || lastBlocker.reason === "not-loaded";
          abandoned = true;
        }
      }

      const twins = identicalVariants(shots);
      if (twins && screen.experiments.some((item) => item.key === plan.experimentKey)) {
        warnings.push(identicalVariantsWarning(screen.route, plan.experimentKey, twins));
      }

      if (readTree && shots.length > 0) {
        const missing = unlocatedIn(screen, shots, plan.experimentKey);
        if (missing.length > 0) unlocated.push({ route: screen.route, triggers: missing });
      }

      screens.push({
        id: screen.id,
        route: screen.route,
        title: screen.title,
        sourceFile: screen.sourceFile,
        status: shots.length === 0 ? status : status === "manual" ? "manual" : "captured",
        role: screen.role,
        experiments: screen.experiments.map((item) => ({
          key: item.key,
          variants: item.variants,
          kind: item.kind,
        })),
        shots,
        triggers: screen.triggers.map((trigger) => ({
          id: trigger.id,
          metric: trigger.metric,
          type: trigger.type,
          emission: trigger.emission === "automatic" ? "automatic" : "interaction",
          label: trigger.label,
          ...(trigger.experimentKey === undefined
            ? {}
            : { experimentKey: trigger.experimentKey }),
          ...(trigger.variant === undefined ? {} : { variant: trigger.variant }),
          ...(trigger.variantOf === undefined ? {} : { variantOf: trigger.variantOf }),
          sourceFile: trigger.sourceFile,
          line: trigger.line,
        })),
      });
    }
  } finally {
    await driver.restoreStatusBar?.();
  }

  const map: ScreenMap = {
    version: SCREEN_MAP_VERSION,
    experimentKey: plan.experimentKey,
    generatedAt: now(),
    capture: { platform: driver.platform, device: deviceName, driver: driver.name, scheme },
    screens,
    edges: plan.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      ...(edge.trigger === undefined ? {} : { trigger: edge.trigger }),
      ...(edge.experimentKey === undefined ? {} : { experimentKey: edge.experimentKey }),
      ...(edge.variant === undefined ? {} : { variant: edge.variant }),
      ...(edge.variantOf === undefined ? {} : { variantOf: edge.variantOf }),
      sourceFile: edge.sourceFile,
      line: edge.line,
    })),
  };

  return {
    map,
    assets,
    blockers,
    warnings,
    unlocated,
    complete:
      blockers.length === 0 &&
      plan.screens.every((planned) => {
        const shots = screens.find((screen) => screen.id === planned.id)?.shots ?? [];
        return variantsToCapture(planned, plan.experimentKey).every((variant) =>
          shots.some((shot) => shot.focusVariant === variant)
        );
      }),
  };
}

/** The server refuses a Screen Map with more screenshots than this (detour-website `MAX_ASSETS_PER_MAP`). */
export const MAX_SHOTS_PER_MAP = 60;

/** Proposed limit for a map of the whole App; detour-website has none yet. Change both together. */
export const MAX_SHOTS_PER_APP_MAP = 200;

export function maxShotsFor(plan: ScreenPlan): number {
  return plan.targetKind === "app" ? MAX_SHOTS_PER_APP_MAP : MAX_SHOTS_PER_MAP;
}

/** How many screenshots a run of `plan` takes at most: identical shots share one upload. */
export function plannedShotCount(plan: ScreenPlan): number {
  return plan.screens.reduce((count, screen) => count + variantsToCapture(screen, plan.experimentKey).length, 0);
}

export { triggerTestId };
