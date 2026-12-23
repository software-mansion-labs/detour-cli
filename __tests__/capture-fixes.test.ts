import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCaptureCommand } from "../src/cli/commands/capture";
import { assessCapture, parseParamFlags } from "../src/cli/domain/capture-plan";
import { loadConfig } from "../src/cli/domain/config";
import { saveCredentials } from "../src/cli/domain/credentials";
import { DashboardHttpError, readJson } from "../src/cli/domain/dashboard";
import { enumerateRoutes } from "../src/cli/domain/screen-graph";
import {
  isDevBanner,
  linkRejected,
  looksLikeAuthWall,
  looksLikeBundleLoading,
  looksLikeDevLauncher,
  looksLikeErrorScreen,
  screenSignature,
  unhandledWarnings,
} from "../src/mcp/capture";
import { ArgentDriver, IosSimctlDriver, type DeviceDriver, type ExecFn, type UiElement } from "../src/mcp/device";
import { redirectDashboard } from "./fixtures/redirect-dashboard";
import { FAKE_APP_ID, GOOD_KEY, recordingUI, startFakeDashboard, type FakeDashboard } from "./helpers/fake-dashboard";

let dashboard: FakeDashboard;
let restoreFetch: () => void;
let tmp: string;

/** The smallest buffer `pngSize` reads, made unique per `label` so each screen hashes differently. */
function png(label: string): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12);
  header.writeUInt32BE(100, 16);
  header.writeUInt32BE(200, 20);
  return Buffer.concat([header, Buffer.from(label)]);
}

const EMPTY_REGISTRY =
  'import { defineRegistry } from "@swmansion/react-native-detour-experiments";\nexport default defineRegistry([]);\n';

/** A project of `files` on top of a config, an empty registry, a tsconfig and an `app.json` with a scheme. */
function project(dependencies: Record<string, string>, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(tmp, "app-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "shop", dependencies }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-native" }, include: ["**/*.ts", "**/*.tsx"] }),
    "app.json": JSON.stringify({ expo: { name: "Shop", scheme: "shop" } }),
    "detour-experiments.config.json": JSON.stringify({ appId: FAKE_APP_ID, registry: "./experiments.ts" }),
    "experiments.ts": EMPTY_REGISTRY,
    ...files,
  };
  for (const [file, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

const SCREEN = "export default function Screen() { return null; }\n";

/** An Expo Router app with a home, a cart, and two routes that take an `id`. */
function expoApp(extra: Record<string, string> = {}): string {
  return project(
    { expo: "*", "expo-router": "*" },
    {
      "app/index.tsx": SCREEN,
      "app/cart.tsx": SCREEN,
      "app/user/[id].tsx": SCREEN,
      "app/order/[id].tsx": SCREEN,
      ...extra,
    }
  );
}

/** Shows a different screen per deep link, with `elements` on every one. */
function fakeDriver(opened: string[], elements: UiElement[] = []): DeviceDriver {
  return {
    name: "argent",
    platform: "ios",
    device: async () => ({ id: "UDID", name: "iPhone", platform: "ios" }),
    openUrl: async (url) => {
      opened.push(url);
    },
    screenshot: async () => png(opened[opened.length - 1] ?? ""),
    elements: async () => elements,
    awaitIdle: async () => undefined,
  };
}

async function capture(
  dir: string,
  opened: string[],
  opts: Parameters<typeof runCaptureCommand>[2],
  elements: UiElement[] = []
) {
  const ui = recordingUI();
  const { status } = await runCaptureCommand(ui, loadConfig({ cwd: dir }), opts, {
    resolveDriver: async () => ({ driver: fakeDriver(opened, elements), argent: "used" }),
    metroStatus: async () => "connected",
    sleep: async () => undefined,
  });
  return { status, output: ui.lines.join("\n") };
}

function plan(dir: string, options: Partial<Parameters<typeof assessCapture>[0]> = {}) {
  return assessCapture({ config: loadConfig({ cwd: dir }), app: true, probeDevice: false, planOnly: true, ...options });
}

/** An Argent that lists its tools and one booted `platform` device, and records every other call. */
function argentExec(platform: "ios" | "android", calls: string[][], failing: string[] = []): ExecFn {
  return async (file, args) => {
    if (failing.includes(file)) throw new Error(`${file} is not available`);
    if (args[0] === "tools") return { stdout: "  screenshot  Take one\n  open-url  Open\n  list-devices  List\n", stderr: "" };
    if (args[1] === "list-devices") {
      return { stdout: JSON.stringify({ devices: [{ platform, udid: "UDID-1", name: "Phone", state: "Booted" }] }), stderr: "" };
    }
    calls.push([file, ...args]);
    return { stdout: "", stderr: "" };
  };
}

const box = { x: 0, y: 0, width: 1, height: 0.1 };
const DEV_LAUNCHER: UiElement[] = [
  { label: "Development Build", frame: box },
  { label: "DEVELOPMENT SERVERS", frame: box },
  { label: "Enter URL manually", frame: box },
];

before(async () => {
  dashboard = await startFakeDashboard();
  restoreFetch = redirectDashboard(dashboard.url);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detour-capture-fixes-"));
  saveCredentials(FAKE_APP_ID, { cliApiKey: GOOD_KEY });
});

after(async () => {
  restoreFetch();
  await dashboard.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("a dashboard error", () => {
  it("names the status, not the page, when the reply is HTML", async () => {
    const page = `<!DOCTYPE html><html><body>${"x".repeat(5000)}</body></html>`;
    const error = await readJson(new Response(page, { status: 404, statusText: "Not Found" })).catch((caught) => caught);
    assert.ok(error instanceof DashboardHttpError);
    assert.match(error.message, /^Dashboard error \(404\): Not Found\n.*no such endpoint/);
    assert.doesNotMatch(error.message, /<html>/);
  });

  it("keeps a short plain reply and the dashboard's own error text", async () => {
    const plain = await readJson(new Response("upstream timed out", { status: 502 })).catch((caught) => caught);
    assert.match(plain.message, /Dashboard error \(502\): upstream timed out$/);
    const body = JSON.stringify({ error: "No such experiment", code: "not_found" });
    const enveloped = await readJson(new Response(body, { status: 404 })).catch((caught) => caught);
    assert.match(enveloped.message, /No such experiment/);
    assert.doesNotMatch(enveloped.message, /no such endpoint/);
  });
});

describe("the Argent driver's status bar", () => {
  it("freezes an iOS simulator's through simctl and clears it afterwards", async () => {
    const calls: string[][] = [];
    const driver = new ArgentDriver("ios", argentExec("ios", calls), ["argent"]);
    await driver.freezeStatusBar();
    await driver.restoreStatusBar();
    assert.deepEqual(
      calls.map((call) => call.slice(0, 5)),
      [
        ["xcrun", "simctl", "status_bar", "UDID-1", "override"],
        ["xcrun", "simctl", "status_bar", "UDID-1", "clear"],
      ]
    );
  });

  it("leaves an Android device alone, and survives a host without xcrun", async () => {
    const calls: string[][] = [];
    const android = new ArgentDriver("android", argentExec("android", calls), ["argent"]);
    await android.freezeStatusBar();
    await android.restoreStatusBar();
    const noXcode = new ArgentDriver("ios", argentExec("ios", calls, ["xcrun"]), ["argent"]);
    await noXcode.freezeStatusBar();
    await noXcode.restoreStatusBar();
    assert.deepEqual(calls, []);
  });
});

describe("opening a link on an iOS simulator", () => {
  it("fronts DeviceHub when this Xcode has no Simulator app", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([file, ...args]);
      if (args[1] === "Simulator") throw new Error("Unable to find application named 'Simulator'");
      return { stdout: "", stderr: "" };
    };
    const driver = new IosSimctlDriver(exec, "UDID-1", "darwin");
    await driver.openUrl("shop://cart");
    await driver.openUrl("shop://");
    assert.deepEqual(calls, [
      ["open", "-a", "Simulator"],
      ["open", "-a", "DeviceHub"],
      ["xcrun", "simctl", "openurl", "UDID-1", "shop://cart"],
      ["xcrun", "simctl", "openurl", "UDID-1", "shop://"],
    ]);
  });

  it("leaves the window alone when Argent can tap the alert itself", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      if (args[0] === "tools") return { stdout: "  gesture-tap  Tap\n  screenshot  Take\n  open-url  Open\n  list-devices  List\n", stderr: "" };
      if (args[1] === "list-devices") {
        return { stdout: JSON.stringify({ devices: [{ platform: "ios", udid: "UDID-1", name: "Phone", state: "Booted" }] }), stderr: "" };
      }
      calls.push([file, ...args]);
      return { stdout: "{}", stderr: "" };
    };
    const driver = new ArgentDriver("ios", exec, ["argent"], undefined, "darwin");
    await driver.discover();
    await driver.openUrl("shop://cart");
    assert.deepEqual(calls, [["argent", "run", "open-url", "--udid", "UDID-1", "--url", "shop://cart"]]);
  });
});

describe("the simctl driver", () => {
  it("shoots to a file it reads and removes, never to \"-\"", async () => {
    let target = "";
    const exec: ExecFn = async (_file, args) => {
      target = args[args.length - 1] ?? "";
      fs.writeFileSync(target, png("home"));
      return { stdout: "", stderr: "" };
    };
    const shot = await new IosSimctlDriver(exec, "UDID-1").screenshot();
    assert.deepEqual(shot, png("home"));
    assert.equal(path.isAbsolute(target), true);
    assert.equal(fs.existsSync(path.dirname(target)), false);
  });
});

describe("the capture plan", { timeout: 60_000 }, () => {
  it("says an app without expo-router has none, and does not read its registry", async () => {
    const dir = project({ expo: "*", "@react-navigation/native": "*" }, { "experiments.ts": "export default 1;\n" });
    const assessment = await plan(dir);
    const issue = assessment.blockers.find((blocker) => blocker.id === "no-expo-router");
    assert.match(issue?.message ?? "", /does not depend on expo-router/);
    assert.match(issue?.fix ?? "", /React Navigation/);
    assert.deepEqual(
      assessment.blockers.map((blocker) => blocker.id),
      ["cli-key-missing", "no-expo-router"]
    );
  });

  it("names the missing directory of an app that does depend on expo-router", async () => {
    const assessment = await plan(project({ expo: "*", "expo-router": "*" }, {}));
    const issue = assessment.blockers.find((blocker) => blocker.id === "no-expo-router");
    assert.match(issue?.message ?? "", /looked for "app" and "src\/app"/);
    assert.doesNotMatch(issue?.message ?? "", /depend/);
  });

  it("prints a command that finds the same config, device and values again", async () => {
    const dir = expoApp();
    const assessment = await plan(dir, {
      deviceId: "UDID-9",
      params: { id: "42" },
      routeParams: { "/order/[id]": { id: "it's 7" } },
    });
    const config = fs.realpathSync(path.join(dir, "detour-experiments.config.json"));
    assert.equal(
      assessment.command?.replace(fs.realpathSync(dir), dir),
      `npx @swmansion/detour-cli capture --app --device UDID-9 --param id=42 --param '/order/[id]:id=it'\\''s 7' --config ${config.replace(fs.realpathSync(dir), dir)}`
    );
  });

  it("fills a segment from its name, a route's own value first, and warns about a value nothing takes", async () => {
    const assessment = await plan(expoApp(), {
      params: { id: "42", slug: "x" },
      routeParams: { "/order/[id]": { id: "7" } },
    });
    assert.deepEqual(assessment.routeParams, { "/order/[id]": { id: "7" }, "/user/[id]": { id: "42" } });
    assert.deepEqual(
      assessment.screens.map((screen) => screen.deepLink),
      ["shop://", "shop://cart", "shop://order/7", "shop://user/42"]
    );
    assert.deepEqual(
      assessment.blockers.filter((blocker) => blocker.id === "param-unused").map((blocker) => blocker.params),
      [["slug"]]
    );
    assert.equal(assessment.blockers.some((blocker) => blocker.id === "dynamic-params"), false);
  });

  it("warns about a route's value whose name is not one of that route's segments", async () => {
    const assessment = await plan(expoApp(), {
      routeParams: { "/order/[id]": { di: "7", id: "8" }, "/cart": { tab: "1" }, "/nowhere": { id: "1" } },
    });
    assert.deepEqual(
      assessment.blockers.filter((blocker) => blocker.id === "param-unused").map((blocker) => blocker.params),
      [["/order/[id]:di", "/cart:tab", "/nowhere"]]
    );
  });

  it("keeps --no-publish in the command it prints", async () => {
    const assessment = await plan(expoApp(), { publish: false });
    assert.match(assessment.command ?? "", /capture --app --no-publish --config /);
  });

  it("tells a run that lacks a value which flag gives it", async () => {
    const assessment = await plan(expoApp());
    const fixes = assessment.blockers.filter((blocker) => blocker.id === "dynamic-params").map((blocker) => blocker.fix);
    assert.equal(fixes.length, 2);
    assert.match(fixes[0] ?? "", /^Pass --param id=<value> \(MCP: routeParams\)/);
  });
});

describe("--param", { timeout: 60_000 }, () => {
  it("reads name=value and /route:name=value, and refuses anything else", () => {
    assert.deepEqual(parseParamFlags(["id=42", "/order/[id]:id=a=b:c", "/:tab=home"]), {
      params: { id: "42" },
      routeParams: { "/order/[id]": { id: "a=b:c" }, "/": { tab: "home" } },
    });
    for (const bad of ["id", "=42", "id=", "/order/[id]"]) {
      assert.throws(() => parseParamFlags([bad]), /--param takes name=value/);
    }
  });

  it("opens dynamic routes with the values, without a prompt", async () => {
    const opened: string[] = [];
    const { status, output } = await capture(expoApp(), opened, { app: true, yes: true, params: ["id=42", "/order/[id]:id=7"] });
    assert.equal(status, "published");
    assert.match(output, /Published 4 screens/);
    assert.deepEqual(opened, ["shop://", "shop://cart", "shop://order/7", "shop://user/42"]);
  });
});

describe("platform files", { timeout: 60_000 }, () => {
  const files = {
    "app/promo.web.tsx": SCREEN,
    "app/cart.ios.tsx": SCREEN,
    "app/cart.android.tsx": SCREEN,
    "app/map.native.tsx": SCREEN,
    "app/index.tsx":
      'import { Menu } from "../components/Menu.web";\nimport { Tabs } from "../components/Tabs";\nexport default function Home() { return <><Menu /><Tabs /></>; }\n',
    "components/Menu.web.tsx": 'import { Link } from "expo-router";\nexport function Menu() { return <Link href="/cart">Cart</Link>; }\n',
    "components/Tabs.tsx": 'import { Link } from "expo-router";\nexport function Tabs() { return <Link href="/map">Map</Link>; }\n',
  };

  it("plans the routes an iOS build bundles, from the file it bundles", () => {
    const dir = expoApp(files);
    const routes = (platform?: "ios" | "android") =>
      enumerateRoutes(path.join(dir, "app"), dir, platform).map((route) => [route.route, route.sourceFile]);
    assert.deepEqual(routes("ios"), [
      ["/", "app/index.tsx"],
      ["/cart", "app/cart.ios.tsx"],
      ["/map", "app/map.native.tsx"],
      ["/order/[id]", "app/order/[id].tsx"],
      ["/user/[id]", "app/user/[id].tsx"],
    ]);
    assert.equal(routes("android").find(([route]) => route === "/cart")?.[1], "app/cart.android.tsx");
    assert.equal(routes().some(([route]) => route === "/promo"), true);
  });

  it("follows no link out of a file of another platform", async () => {
    const assessment = await plan(expoApp(files));
    assert.deepEqual(
      assessment.plan?.edges.map((edge) => [edge.from, edge.to, edge.sourceFile]),
      [["/", "/map", "components/Tabs.tsx"]]
    );
  });
});

describe("the Expo development launcher", { timeout: 60_000 }, () => {
  it("is told from an app screen by its two headings", () => {
    assert.equal(looksLikeDevLauncher(DEV_LAUNCHER), true);
    assert.equal(looksLikeDevLauncher([{ label: "Development servers status", frame: box }]), false);
    assert.equal(looksLikeDevLauncher([]), false);
  });

  it("ends the run at the first screen, with nothing captured or published", async () => {
    const opened: string[] = [];
    const before = dashboard.committedMaps().length;
    const { status, output } = await capture(expoApp(), opened, { app: true, yes: true }, DEV_LAUNCHER);
    assert.equal(status, "incomplete");
    assert.match(output, /Expo development launcher/);
    assert.match(output, /Captured 0 of 4 screens/);
    assert.deepEqual(opened, ["shop://"]);
    assert.equal(dashboard.committedMaps().length, before);
  });
});

const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

/** Expensify's signed-out page as Argent 0.39 reads it: no element says "sign in" or "log in". */
const SIGN_IN_PAGE: UiElement[] = [
  { label: "Expensify logo", frame: at(0.127, 0.16, 0.328, 0.032) },
  { label: "Travel and expense, at the speed of chat", frame: at(0.127, 0.228, 0.746, 0.074) },
  { label: "Get started below.", frame: at(0.127, 0.325, 0.746, 0.023) },
  { role: "AXTextField", label: "Phone or email", testId: "username", frame: at(0.149, 0.395, 0.701, 0.049) },
  { label: "Continue", frame: at(0.127, 0.467, 0.746, 0.059) },
];

const WARNING_BANNER: UiElement = { label: "!, Open debugger to view warnings.", frame: at(0.025, 0.901, 0.95, 0.055) };

/** LogBox's banner for the link React Navigation refused; its payload quotes the "SignIn" route. */
function refusedBanner(route: string): UiElement {
  return {
    label: `2, The action 'RESET' with payload {"routes":[{"name":"SignIn"},{"name":"not-found","path":"${route}"}],"index":1} was not handled by any navigator.`,
    frame: at(0.025, 0.84, 0.95, 0.055),
  };
}

const RED_BOX: UiElement[] = [
  { label: "No script URL provided.", testId: "redbox-error", frame: at(0.05, 0.071, 0.9, 0.156) },
  { label: "Dismiss (ESC)", testId: "redbox-dismiss", frame: at(0, 0.892, 0.25, 0.069) },
  { label: "Reload (⌘R)", testId: "redbox-reload", frame: at(0.25, 0.892, 0.25, 0.069) },
];

const OPEN_IN_ALERT: UiElement[] = [
  { label: "Cancel", frame: at(0.14, 0.52, 0.34, 0.05) },
  { label: "Open", frame: at(0.52, 0.52, 0.34, 0.05) },
];

/** A screen of its own per deep link. */
function appScreen(url: string): UiElement[] {
  return [
    { label: `Title of ${url}`, frame: at(0.1, 0.1, 0.8, 0.05) },
    { label: "Body", frame: at(0.1, 0.2, 0.8, 0.3) },
    { label: "Back", frame: at(0.05, 0.05, 0.1, 0.04) },
  ];
}

type Since = { taps: number; reads: number };

/**
 * A driver that shows `tree(url, since)`, counting taps and tree reads since the link opened. Every
 * screenshot differs from the last, as an animated screen's does.
 */
function scriptedDriver(
  opened: string[],
  taps: Array<[number, number]>,
  tree: (url: string, since: Since) => UiElement[]
): DeviceDriver {
  let frames = 0;
  let reads = 0;
  let tapsAtOpen = 0;
  return {
    name: "argent",
    platform: "ios",
    device: async () => ({ id: "UDID", name: "iPhone", platform: "ios" }),
    openUrl: async (url) => {
      opened.push(url);
      reads = 0;
      tapsAtOpen = taps.length;
    },
    screenshot: async () => png(`frame ${(frames += 1)}`),
    elements: async () => tree(opened[opened.length - 1] ?? "", { taps: taps.length - tapsAtOpen, reads: (reads += 1) }),
    tap: async (x, y) => {
      taps.push([x, y]);
    },
    awaitIdle: async () => undefined,
  };
}

/** Captures the whole of `expoApp()` through `tree`, uploading nothing. */
async function captureScripted(tree: (url: string, since: Since) => UiElement[]) {
  const opened: string[] = [];
  const taps: Array<[number, number]> = [];
  const ui = recordingUI();
  const { status } = await runCaptureCommand(
    ui,
    loadConfig({ cwd: expoApp() }),
    { app: true, yes: true, publish: false, params: ["id=1"] },
    {
      resolveDriver: async () => ({ driver: scriptedDriver(opened, taps, tree), argent: "used" }),
      metroStatus: async () => "connected",
      sleep: async () => undefined,
    }
  );
  return { status, opened, taps, output: ui.lines.join("\n") };
}

describe("what a screen shows", () => {
  it("knows a sign-in form by a field that takes a phone or an email", () => {
    assert.equal(looksLikeAuthWall(SIGN_IN_PAGE), true);
    assert.equal(looksLikeAuthWall([{ role: "AXTextField", label: "Phone number, username, or email", frame: box }]), true);
    assert.equal(looksLikeAuthWall([{ role: "AXTextField", label: "Email", frame: box }]), false);
    assert.equal(looksLikeAuthWall([{ role: "AXStaticText", label: "Phone or email", frame: box }]), false);
  });

  it("knows a control that signs in, not a sentence or a setting that mentions it", () => {
    const wall = (label: string) => looksLikeAuthWall([{ label, frame: box }]);
    assert.deepEqual(["Sign in", "Log in with Google", "Sign up for free", "Continue with Apple"].map(wall), [true, true, true, true]);
    assert.deepEqual(
      ["Your session has expired. Please sign in again.", "Please sign in again.", "Sign in & security", "Authorize payments"].map(wall),
      [false, false, false, false]
    );
  });

  it("takes a LogBox banner by its place at the foot of the screen, not any row that starts with a count", () => {
    assert.equal(isDevBanner(WARNING_BANNER), true);
    assert.equal(isDevBanner({ label: "3, items in your cart", frame: at(0.05, 0.5, 0.9, 0.06) }), false);
  });

  it("does not read a dev banner that quotes a SignIn route as a sign-in screen", () => {
    assert.equal(looksLikeAuthWall([...appScreen("shop://tools"), refusedBanner("/sign-in-modal")]), false);
  });

  it("knows the red error screen and LogBox's full-screen error, not a lone Dismiss button", () => {
    assert.equal(looksLikeErrorScreen(RED_BOX), true);
    assert.equal(looksLikeErrorScreen([{ label: "Dismiss", frame: box }, { label: "Minimize", frame: box }]), true);
    assert.equal(looksLikeErrorScreen([{ label: "Dismiss", frame: box }, { label: "Reload", frame: box }]), false);
  });

  it("knows the loading banner across the top, not the same words lower down", () => {
    const strip = at(0.025, 0.08, 0.95, 0.016);
    assert.equal(looksLikeBundleLoading([{ label: "Bundling with Re.Pack 38%…", frame: strip }]), true);
    assert.equal(looksLikeBundleLoading([{ label: "Downloading 100%…", frame: strip }]), true);
    assert.equal(looksLikeBundleLoading([{ label: "Downloading update…", frame: at(0.1, 0.5, 0.8, 0.05) }]), false);
  });

  it("knows a link React Navigation refused by the path in the warning", () => {
    assert.equal(linkRejected([refusedBanner("/cart")], "/cart"), true);
    assert.equal(linkRejected([refusedBanner("/cart")], "/car"), false);
    assert.equal(linkRejected([refusedBanner("/cart?tab=1")], "/cart"), true);
  });

  it("ignores a refusal that was on screen before the link opened, until LogBox recounts it", () => {
    const first = refusedBanner("/cart");
    const again = { ...first, label: first.label?.replace(/^2,/, "3,") };
    assert.equal(linkRejected([first], "/cart", unhandledWarnings([first])), false);
    assert.equal(linkRejected([again], "/cart", unhandledWarnings([first])), true);
  });

  it("gives one signature to a screen that moved or grew a dev banner, and none to a bare one", () => {
    const moved = SIGN_IN_PAGE.map((element) => ({ ...element, frame: { ...element.frame, y: element.frame.y + 0.026 } }));
    assert.equal(screenSignature([...moved, WARNING_BANNER]), screenSignature(SIGN_IN_PAGE));
    assert.notEqual(screenSignature(appScreen("shop://a")), screenSignature(appScreen("shop://b")));
    assert.equal(screenSignature(SIGN_IN_PAGE.slice(0, 2)), "");
  });
});

describe("reading the screen through Argent", () => {
  const RAW_TREE = [
    "Source: ax-service | Mode: flat | Frame: (x,y,w,h) [0,1]",
    "ROOT AXGroup (0,0,1,1)",
    '  AXStaticText "13:52" hint="Swipe down with three fingers, Double-tap to scroll to top" (0.129,0.026,0.112,0.023)',
    '  AXGroup "Cellular" value="No signal" hint="Swipe down" (0.717,0.03,0.048,0.014)',
    '  AXTextField "Phone or email" id="username" (0.149,0.395,0.701,0.049)',
    '  AXButton "Continue" @(0.5,0.497)',
  ].join("\n");

  /** An Argent with a `describe` tool whose help is `help`; records the arguments of each real describe. */
  function describeExec(help: string, calls: string[][]): ExecFn {
    return async (_file, args) => {
      if (args[0] === "tools") return { stdout: "  describe  Read\n  screenshot  Take\n  open-url  Open\n  list-devices  List\n", stderr: "" };
      if (args[1] === "list-devices") {
        return { stdout: JSON.stringify({ devices: [{ platform: "ios", udid: "UDID-1", name: "Phone", state: "Booted" }] }), stderr: "" };
      }
      if (args.includes("--help")) return { stdout: help, stderr: "" };
      calls.push(args);
      return { stdout: JSON.stringify({ description: RAW_TREE }), stderr: "" };
    };
  }

  it("asks for every frame when describe has --raw, and skips the hint", async () => {
    const calls: string[][] = [];
    const driver = new ArgentDriver("ios", describeExec("Flags:\n  --raw  boolean  Return the unpruned tree", calls), ["argent"]);
    await driver.discover();
    assert.deepEqual(await driver.elements(), [
      { frame: at(0.129, 0.026, 0.112, 0.023), role: "AXStaticText", label: "13:52" },
      { frame: at(0.717, 0.03, 0.048, 0.014), role: "AXGroup", label: "Cellular", text: "No signal" },
      { frame: at(0.149, 0.395, 0.701, 0.049), role: "AXTextField", testId: "username", label: "Phone or email" },
    ]);
    assert.deepEqual(calls, [["run", "describe", "--udid", "UDID-1", "--raw"]]);
  });

  it("leaves --raw out for an Argent whose describe has no such flag", async () => {
    const calls: string[][] = [];
    const driver = new ArgentDriver("ios", describeExec("Flags:\n  --udid <value>", calls), ["argent"]);
    await driver.discover();
    await driver.elements();
    assert.deepEqual(calls, [["run", "describe", "--udid", "UDID-1"]]);
  });
});

describe("a capture run", { timeout: 60_000 }, () => {
  it("saves no screen when every link lands on a sign-in page that never says sign in", async () => {
    const { output, taps } = await captureScripted((_url, since) => [...SIGN_IN_PAGE, ...(since.taps === 0 ? [WARNING_BANNER] : [])]);
    assert.match(output, /Captured 0 of 4 screens/);
    assert.equal(output.match(/is showing a sign-in screen/g)?.length, 4);
    assert.equal(taps.length, 0);
  });

  const EMPTY_LIST: UiElement[] = [
    { label: "Nothing here yet", frame: box },
    { label: "Items you add show up here", frame: box },
    { label: "Add an item", frame: box },
  ];

  it("saves two routes that show the same screen with a warning, and refuses the ones after", async () => {
    const { output } = await captureScripted(() => EMPTY_LIST);
    assert.match(output, /Captured 2 of 4 screens/);
    assert.match(output, /\/cart shows the same screen as \/\. Fine if both routes are meant to show it/);
    assert.match(output, /\/order\/\[id\] — Opening \/order\/\[id\] showed the same screen as \/ and \/cart/);
    assert.equal(output.match(/most likely did not open/g)?.length, 2);
  });

  it("saves both routes of an alias", async () => {
    const { output } = await captureScripted((url) => (/^shop:\/\/(cart)?$/.test(url) ? EMPTY_LIST : appScreen(url)));
    assert.match(output, /Captured 4 screens/);
    assert.match(output, /\/cart shows the same screen as \//);
  });

  it("saves no screen of React Native's error screen", async () => {
    const { output } = await captureScripted(() => RED_BOX);
    assert.match(output, /Captured 0 of 4 screens/);
    assert.equal(output.match(/shows React Native's error screen/g)?.length, 4);
  });

  it("waits for the loading banner to go, and ends the run when it never does", async () => {
    const loading: UiElement[] = [{ label: "Bundling 38%…", frame: at(0.025, 0.08, 0.95, 0.016) }];
    const loaded = await captureScripted((url, since) => (since.reads <= 4 ? loading : appScreen(url)));
    assert.match(loaded.output, /Waiting for the app's bundle to load/);
    assert.match(loaded.output, /Captured 4 screens/);
    const stuck = await captureScripted(() => loading);
    assert.match(stuck.output, /\/ was still loading the app's bundle after 120 s/);
    assert.match(stuck.output, /Captured 0 of 4 screens/);
    assert.deepEqual(stuck.opened, ["shop://"]);
  });

  it("taps a system alert until it is gone, and refuses the screen when it stays", async () => {
    const gone = await captureScripted((url, since) => (since.taps < 2 ? OPEN_IN_ALERT : appScreen(url)));
    assert.match(gone.output, /Captured 4 screens/);
    assert.equal(gone.taps.length, 8);
    assert.deepEqual(gone.taps[0]?.map((value) => Number(value.toFixed(3))), [0.69, 0.545]);
    const stays = await captureScripted(() => OPEN_IN_ALERT);
    assert.match(stays.output, /A system alert stayed over \/ after 3 taps/);
    assert.match(stays.output, /Captured 0 of 4 screens/);
  });

  it("waits for the bundle that starts loading once the alert is tapped", async () => {
    const loading: UiElement[] = [{ label: "Bundling 38%…", frame: at(0.025, 0.08, 0.95, 0.016) }];
    const { output, taps } = await captureScripted((url, since) =>
      since.taps === 0 ? OPEN_IN_ALERT : since.reads <= 8 ? loading : appScreen(url)
    );
    assert.match(output, /Waiting for the app's bundle to load/);
    assert.match(output, /Captured 4 screens/);
    assert.equal(taps.length, 4);
  });

  it("taps the app's own small OK button once and keeps the screen", async () => {
    const ok: UiElement = { label: "OK", frame: at(0.3, 0.6, 0.35, 0.05) };
    const { output, taps } = await captureScripted((url) => [...appScreen(url), ok]);
    assert.match(output, /Captured 4 screens/);
    assert.equal(taps.length, 4);
  });

  it("keeps a screen whose old refusal is still on screen, and taps a banner that stays only once", async () => {
    const { output, taps } = await captureScripted((url) => [...appScreen(url), refusedBanner("/cart")]);
    assert.match(output, /Captured 4 screens/);
    assert.match(output, /warning banners are in some shots/);
    assert.equal(taps.length, 1);
  });

  it("closes LogBox's banners before the shot, and warns when they stay", async () => {
    const closed = await captureScripted((url, since) => [...appScreen(url), ...(since.taps === 0 ? [WARNING_BANNER] : [])]);
    assert.match(closed.output, /Captured 4 screens/);
    assert.doesNotMatch(closed.output, /warning banners are in some shots/);
    assert.deepEqual(closed.taps[0]?.map((value) => Number(value.toFixed(2))), [0.92, 0.93]);
    const stays = await captureScripted((url) => [...appScreen(url), WARNING_BANNER]);
    assert.match(stays.output, /warning banners are in some shots/);
    assert.equal(stays.taps.length, 1);
  });

  it("refuses the one route React Navigation reported as unhandled", async () => {
    const { output } = await captureScripted((url, since) => [
      ...appScreen(url),
      ...(url === "shop://cart" && since.taps === 0 ? [refusedBanner("/cart")] : []),
    ]);
    assert.match(output, /\/cart — The app has no screen for \/cart in its current state/);
    assert.match(output, /Captured 3 of 4 screens/);
  });
});
