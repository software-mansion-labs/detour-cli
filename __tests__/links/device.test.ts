import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecFn } from "../../src/mcp/device";
import {
  parseAmStartActivity,
  parseAppLinks,
  parseLsdHandler,
  parseTopTaskPackage,
  probeAndroid,
  probeIosSimulator,
  swcEntries,
} from "../../src/cli/domain/links/device-probe";
import { parsePlistXml, unarchive } from "../../src/cli/domain/links/keyed-archive";
import { fixtureDir } from "./helpers";

const FIXTURES = path.join(__dirname, "..", "fixtures", "device");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

const UDID = "78BED9A9-C678-45C5-9B1D-73E85A5940B1";
const HOST = "acme.godetour.link";
const URL_IN_AASA = new URL(`https://${HOST}/abc123/promo`);
const BOOTED = JSON.stringify({ devices: { "iOS-26-5": [{ udid: UDID, name: "iPhone 17 Pro", state: "Booted" }] } });

/** Answers each command by the first rule whose pattern matches `file args…`; unmatched commands fail. */
function scriptedExec(rules: [RegExp, string | Error][]): ExecFn {
  return (async (file: string, args: string[]) => {
    const line = [file, ...args].join(" ");
    const rule = rules.find(([pattern]) => pattern.test(line));
    if (!rule) throw new Error(`unexpected command: ${line}`);
    if (rule[1] instanceof Error) throw rule[1];
    return { stdout: rule[1], stderr: "" };
  }) as ExecFn;
}

function aasaFetch(appID: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ applinks: { apps: [], details: [{ appID, paths: ["/abc123/*"] }] } }), { status: 200 })) as unknown as typeof fetch;
}

/** A home directory holding the simulator's swc.db where the probe looks for it. */
function simulatorHome(): string {
  return fixtureDir({ [`Library/Developer/CoreSimulator/Devices/${UDID}/data/Containers/Data/InternalDaemon/X/com.apple.SharedWebCredentials/swc.db`]: "binary" });
}

function iosExec(log: string, installed = true): ExecFn {
  return scriptedExec([
    [/simctl list devices booted/, BOOTED],
    [/simctl get_app_container/, installed ? "/path/App.app" : new Error("No such app")],
    [/simctl openurl/, ""],
    [/log show/, log],
    [/^plutil/, fixture("swc-db.xml")],
  ]);
}

const noSleep = async () => {};

describe("links device probes", () => {
  it("reads which app lsd opened", () => {
    assert.equal(parseLsdHandler(fixture("ios-lsd-safari.log")), "com.apple.mobilesafari");
    assert.equal(parseLsdHandler(fixture("ios-lsd-app.log")), "com.acme.app");
  });

  it("unarchives swc.db entries with their date and error", () => {
    const entries = swcEntries(unarchive(parsePlistXml(fixture("swc-db.xml"))));
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0], { service: "applinks", host: HOST, appID: "ABCDE12345.com.acme.app", modeOfOperation: 0, lastChecked: "2026-10-27T13:35:08.342Z" });
    assert.equal(entries[1]?.error, "SWCERR00401 Bad JSON content");
  });

  it("iOS: a correct Team ID lands in the app", async () => {
    const result = await probeIosSimulator({ url: URL_IN_AASA, exec: iosExec(fixture("ios-lsd-app.log")), bundleId: "com.acme.app", sleep: noSleep, home: simulatorHome(), fetchImpl: aasaFetch("ABCDE12345.com.acme.app") });
    assert.equal(result.landedIn, "app");
    assert.deepEqual(result.checks, []);
  });

  it("iOS: another Team ID in the AASA is named as the reason", async () => {
    const result = await probeIosSimulator({ url: URL_IN_AASA, exec: iosExec(fixture("ios-lsd-safari.log")), bundleId: "com.acme.app", sleep: noSleep, home: simulatorHome(), fetchImpl: aasaFetch("ZZZZZ99999.com.acme.app") });
    assert.equal(result.landedIn, "browser");
    assert.deepEqual(result.checks.map((c) => c.id), ["device-team-id-mismatch"]);
    assert.match(result.checks[0]!.message, /signed as ABCDE12345\.com\.acme\.app/);
  });

  it("iOS: a path outside the AASA is named as the reason", async () => {
    const result = await probeIosSimulator({ url: new URL(`https://${HOST}/other/x`), exec: iosExec(fixture("ios-lsd-safari.log")), bundleId: "com.acme.app", sleep: noSleep, home: simulatorHome(), fetchImpl: aasaFetch("ABCDE12345.com.acme.app") });
    assert.deepEqual(result.checks.map((c) => c.id), ["aasa-path-unmatched"]);
  });

  it("iOS: an app that is not installed is named as the reason", async () => {
    const result = await probeIosSimulator({ url: URL_IN_AASA, exec: iosExec(fixture("ios-lsd-safari.log"), false), bundleId: "com.acme.app", sleep: noSleep, home: simulatorHome() });
    assert.equal(result.landedIn, "browser");
    assert.deepEqual(result.checks.map((c) => c.id), ["device-app-not-installed"]);
  });

  it("iOS: no swc.db record yet, and unrecognized output, are reported without failing", async () => {
    const pending = await probeIosSimulator({ url: new URL("https://other.godetour.link/abc123/x"), exec: iosExec(fixture("ios-lsd-safari.log")), bundleId: "com.acme.app", sleep: noSleep, home: simulatorHome() });
    assert.deepEqual(pending.checks.map((c) => c.id), ["swc-entry-pending"]);
    const unknown = await probeIosSimulator({ url: URL_IN_AASA, exec: iosExec("nothing here"), bundleId: "com.acme.app", sleep: noSleep, home: fixtureDir({}) });
    assert.equal(unknown.landedIn, "unknown");
    assert.ok(unknown.checks.every((c) => c.id === "device-result-unknown"));
  });

  it("Android: reads the last component, the top task and the app link states", () => {
    assert.equal(parseAmStartActivity(fixture("android-am-start-debug-link.txt")), "com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity");
    assert.equal(parseTopTaskPackage(fixture("android-dumpsys-tasks.txt")), "com.google.android.youtube");
    const links = parseAppLinks(fixture("android-get-app-links.txt"));
    assert.equal(links.states["messages.google.com"], "verified");
    assert.equal(links.signatures[0]?.slice(0, 5), "0B:C6");
  });

  function androidExec(start: string, extra: [RegExp, string | Error][] = []): ExecFn {
    return scriptedExec([
      [/^adb devices$/, "List of devices attached\nemulator-5554\tdevice\n"],
      [/pm path/, "package:/data/app/~~x/com.google.android.apps.messaging-1/base.apk\n"],
      [/getprop ro.build.version.sdk/, "37\n"],
      [/am start --debug-link/, start],
      [/am start -W/, start],
      [/pm get-app-links/, fixture("android-get-app-links.txt")],
      ...extra,
    ]);
  }

  const assetlinks = (fingerprint: string) =>
    (async () =>
      new Response(
        JSON.stringify([{ relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: "com.google.android.apps.messaging", sha256_cert_fingerprints: [fingerprint] } }]),
        { status: 200 }
      )) as unknown as typeof fetch;

  it("Android: the browser, with Android's explanation and the installed key compared", async () => {
    const result = await probeAndroid({ url: new URL("https://messages.google.com/web"), exec: androidExec(fixture("android-am-start-debug-link.txt")), packageName: "com.google.android.apps.messaging", fetchImpl: assetlinks("11:22") });
    assert.equal(result.landedIn, "browser");
    assert.equal(result.handler, "com.android.chrome");
    assert.deepEqual(result.checks.map((c) => c.id), ["device-link-resolution", "device-fingerprint-mismatch"]);
  });

  it("Android: a host the app does not declare is named as the reason", async () => {
    const result = await probeAndroid({ url: new URL(`https://${HOST}/abc123/x`), exec: androidExec(fixture("android-am-start-chrome.txt")), packageName: "com.google.android.apps.messaging", fetchImpl: assetlinks(parseAppLinks(fixture("android-get-app-links.txt")).signatures[0]!) });
    assert.deepEqual(result.checks.map((c) => c.id), ["device-host-not-declared"]);
  });

  it("Android: the app behind a permission prompt counts as the app", async () => {
    const exec = androidExec(fixture("android-am-start-app.txt"), [[/dumpsys activity activities/, fixture("android-dumpsys-tasks.txt")]]);
    const result = await probeAndroid({ url: new URL("https://www.youtube.com/watch?v=x"), exec, packageName: "com.google.android.youtube" });
    assert.equal(result.landedIn, "app");
  });

  it("Android: a chooser is reported as such", async () => {
    const chooser = "Status: ok\nActivity: android/com.android.internal.app.ResolverActivity\nComplete\n";
    const result = await probeAndroid({ url: new URL(`https://${HOST}/abc123/x`), exec: androidExec(chooser), packageName: "com.google.android.apps.messaging", fetchImpl: assetlinks("11:22") });
    assert.equal(result.landedIn, "chooser");
  });
});
