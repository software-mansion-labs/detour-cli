import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCaptureCommand } from "../src/cli/commands/capture";
import { loadConfig } from "../src/cli/domain/config";
import { saveCredentials } from "../src/cli/domain/credentials";
import { routeIdForFile, type ScreenPlanScreen } from "../src/cli/domain/screen-graph";
import { forcedVariants, isSignInRoute } from "../src/mcp/capture";
import type { DeviceDriver } from "../src/mcp/device";
import { APP_MAP_KEY, type ScreenMap } from "../src/types/screen-map";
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

/** An Expo Router app with a static, a dynamic and a sign-in route, an API route, and an empty registry. */
function expoApp(): string {
  const dir = fs.mkdtempSync(path.join(tmp, "app-"));
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "shop", dependencies: { expo: "*", "expo-router": "*" } }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-native" }, include: ["**/*.ts", "**/*.tsx"] }),
    "app.json": JSON.stringify({ expo: { name: "Shop", scheme: "shop" } }),
    "detour-experiments.config.json": JSON.stringify({ appId: FAKE_APP_ID, registry: "./experiments.ts" }),
    "experiments.ts": 'import { defineRegistry } from "@swmansion/react-native-detour-experiments";\nexport default defineRegistry([]);\n',
    "app/_layout.tsx": "export default function Layout() { return null; }\n",
    "app/index.tsx": 'import { Link } from "expo-router";\nexport default function Home() { return <Link href="/cart">Cart</Link>; }\n',
    "app/cart.tsx": "export default function Cart() { return null; }\n",
    "app/user/[id].tsx": "export default function User() { return null; }\n",
    "app/(auth)/login.tsx": "export default function Login() { return null; }\n",
    "app/hello+api.ts": "export function GET() { return new Response(); }\n",
  };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

/** Shows a different screen per deep link, with a sign-in button on every one. */
function fakeDriver(opened: string[]): DeviceDriver {
  return {
    name: "argent",
    platform: "ios",
    device: async () => ({ id: "UDID", name: "iPhone", platform: "ios" }),
    openUrl: async (url) => {
      opened.push(url);
    },
    screenshot: async () => png(opened[opened.length - 1] ?? ""),
    elements: async () => (opened[opened.length - 1]?.includes("login") ? [{ label: "Sign in", frame: { x: 0, y: 0, width: 1, height: 0.1 } }] : []),
    awaitIdle: async () => undefined,
  };
}

async function capture(dir: string, opened: string[], opts: Parameters<typeof runCaptureCommand>[2]) {
  const ui = recordingUI();
  const { status } = await runCaptureCommand(ui, loadConfig({ cwd: dir }), opts, {
    resolveDriver: async () => ({ driver: fakeDriver(opened), argent: "used" }),
    metroStatus: async () => "connected",
    sleep: async () => undefined,
  });
  return { status, output: ui.lines.join("\n") };
}

before(async () => {
  dashboard = await startFakeDashboard();
  restoreFetch = redirectDashboard(dashboard.url);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "detour-capture-app-"));
  saveCredentials(FAKE_APP_ID, { cliApiKey: GOOD_KEY });
});

after(async () => {
  restoreFetch();
  await dashboard.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("capture --app", { timeout: 60_000 }, () => {
  it("publishes one shot per reachable route to the app endpoint and leaves the rest without one", async () => {
    const dir = expoApp();
    const opened: string[] = [];
    const before = dashboard.committedMaps().length;
    const { status, output } = await capture(dir, opened, { app: true, yes: true });

    assert.equal(status, "published");
    assert.match(output, /No screenshot for: \/user\/\[id\]/);
    assert.match(output, /Published 3 of 4 screens/);
    assert.deepEqual(opened, ["shop://", "shop://cart", "shop://login"]);
    const [commit] = dashboard.committedMaps().slice(before);
    assert.equal(commit?.path, "/api/experiments/screens");
    const map = commit?.map as unknown as ScreenMap;
    assert.equal(map.experimentKey, APP_MAP_KEY);
    assert.deepEqual(
      map.screens.map((screen) => [screen.route, screen.status, screen.shots.length]),
      [
        ["/", "captured", 1],
        ["/cart", "captured", 1],
        ["/login", "captured", 1],
        ["/user/[id]", "manual", 0],
      ]
    );
    assert.deepEqual(map.edges.map((edge) => [edge.from, edge.to]), [["/", "/cart"]]);
    assert.ok(fs.existsSync(path.join(dir, ".detour-experiments", "screens", "_app.map.json")));
  });

  it("plans every route without a device or a key in the registry", async () => {
    const opened: string[] = [];
    const { status } = await capture(expoApp(), opened, { app: true, planOnly: true, yes: true });
    assert.equal(status, "planned");
    assert.deepEqual(opened, []);
  });

  it("refuses a key or --no-neighbours beside --app", async () => {
    const dir = expoApp();
    await assert.rejects(capture(dir, [], { app: true, id: "PromoBanner", yes: true }), /takes no key/);
    await assert.rejects(capture(dir, [], { app: true, neighbours: false, yes: true }), /--no-neighbours/);
  });
});

describe("app map helpers", () => {
  const screen: ScreenPlanScreen = {
    id: "/cart",
    route: "/cart",
    title: "Cart",
    sourceFile: "app/cart.tsx",
    role: "focus",
    experiments: [
      { key: "Promo", variants: ["A", "B"], kind: "experiment" },
      { key: "DarkMode", variants: ["A", "B"], kind: "flag", defaultVariant: "B" },
    ],
    triggers: [],
  };

  it("forces every experiment to A and every flag to its default in an app shot", () => {
    assert.deepEqual(forcedVariants(screen, APP_MAP_KEY, "A"), { Promo: "A", DarkMode: "B" });
  });

  it("still forces the focused key's variant in a key's shot", () => {
    assert.deepEqual(forcedVariants(screen, "Promo", "B"), { DarkMode: "B", Promo: "B" });
  });

  it("does not list an API route as a screen", () => {
    assert.equal(routeIdForFile("hello+api.ts"), null);
    assert.equal(routeIdForFile("hello.tsx"), "/hello");
  });

  it("knows a sign-in route by its path or its group", () => {
    assert.equal(isSignInRoute({ sourceFile: "app/(auth)/welcome.tsx" }), true);
    assert.equal(isSignInRoute({ sourceFile: "app/sign-in.tsx" }), true);
    assert.equal(isSignInRoute({ sourceFile: "app/settings/login-history.tsx" }), false);
  });
});
