import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecFn } from "../../src/mcp/device";
import { detailMatchesUrl, parseAasa, wildcardMatch } from "../../src/cli/domain/links/aasa";
import { runLinksDoctor, type LinksDoctorOptions } from "../../src/cli/domain/links/doctor";
import { readProject } from "../../src/cli/domain/links/project";
import { fixtureDir } from "./helpers";

const HOST = "acme.godetour.link";
const TEAM = "ABCDE12345";
const BUNDLE = "com.acme.app";
const KEY = "FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C";

const AASA = { applinks: { apps: [], details: [{ appID: `${TEAM}.${BUNDLE}`, paths: ["/abc123/*", "/abc123", "/abc123*"] }] } };
const ASSETLINKS = [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: BUNDLE, sha256_cert_fingerprints: [KEY] },
  },
];

type Route = { status: number; body?: unknown; headers?: Record<string, string> };

/** Answers by URL prefix; every other URL is a network error. */
function fakeFetch(routes: Record<string, Route>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!key) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const route = routes[key]!;
    return new Response(route.body === undefined ? "" : typeof route.body === "string" ? route.body : JSON.stringify(route.body), {
      status: route.status,
      headers: route.headers ?? {},
    });
  }) as typeof fetch;
}

function healthyRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  return {
    [`https://${HOST}/.well-known/apple-app-site-association`]: { status: 200, body: AASA },
    [`https://app-site-association.cdn-apple.com/a/v1/${HOST}`]: { status: 200, body: AASA },
    [`https://${HOST}/.well-known/assetlinks.json`]: { status: 200, body: ASSETLINKS },
    "https://digitalassetlinks.googleapis.com/": { status: 200, body: { linked: true } },
    ...overrides,
  };
}

const keytool: ExecFn = async () => ({ stdout: `Alias name: androiddebugkey\n SHA256: ${KEY}\n`, stderr: "" });

type AppOverrides = { ios?: Record<string, unknown>; android?: Record<string, unknown>; deps?: Record<string, string>; env?: string };

function expoApp(overrides: AppOverrides = {}): string {
  return fixtureDir({
    "package.json": JSON.stringify({ dependencies: overrides.deps ?? { expo: "54.0.0", "@swmansion/react-native-detour": "2.3.2" } }),
    "app.json": JSON.stringify({
      expo: {
        ios: { bundleIdentifier: BUNDLE, appleTeamId: TEAM, associatedDomains: [`applinks:${HOST}`], ...overrides.ios },
        android: {
          package: BUNDLE,
          intentFilters: [{ action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: HOST, pathPrefix: "/abc123" }], category: ["BROWSABLE", "DEFAULT"] }],
          ...overrides.android,
        },
      },
    }),
    "android/app/debug.keystore": "binary",
    ".env": overrides.env ?? "EXPO_PUBLIC_DETOUR_APP_ID=app\nEXPO_PUBLIC_DETOUR_API_KEY=key\n",
  });
}

async function doctor(app: AppOverrides = {}, routes: Record<string, Route> = healthyRoutes(), extra: Partial<LinksDoctorOptions> = {}) {
  const dir = expoApp(app);
  return runLinksDoctor({ project: await readProject(dir), exec: keytool, fetchImpl: fakeFetch(routes), home: fixtureDir({}), ...extra });
}

function ids(report: { checks: { id: string }[] }): string[] {
  return report.checks.map((check) => check.id);
}

describe("links doctor", () => {
  it("passes a healthy Expo app with no checks", async () => {
    const report = await doctor({}, healthyRoutes(), { url: `https://${HOST}/abc123/promo` });
    assert.deepEqual(ids(report), []);
    assert.equal(report.ok, true);
    assert.deepEqual(report.hosts, [HOST]);
  });

  it("matches legacy paths, NOT patterns and components", () => {
    const aasa = parseAasa({ applinks: { details: [{ appIDs: ["T.b"], components: [{ "/": "/abc/private*", exclude: true }, { "/": "/abc/*" }] }] } })!;
    assert.equal(detailMatchesUrl(aasa.details[0]!, new URL("https://h/abc/promo")), true);
    assert.equal(detailMatchesUrl(aasa.details[0]!, new URL("https://h/abc/private/1")), false);
    assert.equal(detailMatchesUrl({ appIDs: [], paths: ["NOT /abc/x", "/abc/*"] }, new URL("https://h/abc/x")), false);
    assert.equal(wildcardMatch("/a?c", "/abc"), true);
  });

  it("flags the iOS config problems it can see without the network", async () => {
    const report = await doctor({ ios: { appleTeamId: undefined, associatedDomains: [`applinks:${HOST}:8080`, `applinks:${HOST}?mode=developer`] } }, healthyRoutes(), { offline: true });
    assert.deepEqual(ids(report).filter((id) => id.startsWith("ios")), ["ios-domain-port", "ios-developer-mode", "ios-team-id-unknown"]);
    assert.ok(report.skipped.some((item) => item.includes("AASA")));
  });

  it("reports an app with no applinks entry and no bundle ID", async () => {
    assert.deepEqual(ids(await doctor({ ios: { associatedDomains: [] } }, healthyRoutes(), { platform: "ios" })), ["ios-no-associated-domains"]);
    assert.ok(ids(await doctor({ ios: { bundleIdentifier: undefined } }, healthyRoutes(), { platform: "ios" })).includes("ios-bundle-id-unknown"));
  });

  it("reports a redirect, a host Detour has no App for, and an unreachable AASA", async () => {
    const aasaUrl = `https://${HOST}/.well-known/apple-app-site-association`;
    const run = (route: Route) => doctor({}, healthyRoutes({ [aasaUrl]: route }), { platform: "ios" });
    assert.deepEqual(ids(await run({ status: 301, headers: { location: "https://www.acme.example/" } })), ["aasa-redirect"]);
    assert.deepEqual(ids(await run({ status: 404, body: { error: "No entry found" } })), ["aasa-not-configured"]);
    assert.deepEqual(ids(await run({ status: 500, body: "oops" })), ["aasa-unreachable"]);
  });

  it("reports a Team ID the AASA does not list, and a dashboard missing it", async () => {
    const wrongTeam = await doctor({ ios: { appleTeamId: "ZZZZZ99999" } }, healthyRoutes(), { platform: "ios" });
    assert.deepEqual(ids(wrongTeam), ["aasa-app-missing"]);
    assert.match(wrongTeam.checks[0]!.message, /another Team ID/);
    const aasaUrl = `https://${HOST}/.well-known/apple-app-site-association`;
    const incomplete = { applinks: { apps: [], details: [{ appID: `null.${BUNDLE}`, paths: ["/abc123/*"] }] } };
    const report = await doctor({}, healthyRoutes({ [aasaUrl]: { status: 200, body: incomplete } }), { platform: "ios" });
    assert.match(report.checks.find((c) => c.id === "aasa-app-missing")!.message, /missing the Team ID or the Bundle ID/);
  });

  it("reports a link path outside the AASA and a link on another host", async () => {
    assert.deepEqual(ids(await doctor({}, healthyRoutes(), { platform: "ios", url: `https://${HOST}/other/x` })), ["aasa-path-unmatched"]);
    assert.deepEqual(ids(await doctor({}, healthyRoutes(), { platform: "ios", url: "https://other.godetour.link/abc123/x" })), ["url-host-unknown"]);
  });

  it("warns about a mixed AASA format and a stale CDN copy, and skips the CDN in developer mode", async () => {
    const aasaUrl = `https://${HOST}/.well-known/apple-app-site-association`;
    const mixed = { applinks: { details: [{ appID: `${TEAM}.${BUNDLE}`, paths: ["/abc123/*"], components: [{ "/": "/abc123/*" }] }] } };
    const cdnUrl = `https://app-site-association.cdn-apple.com/a/v1/${HOST}`;
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ [aasaUrl]: { status: 200, body: mixed }, [cdnUrl]: { status: 200, body: mixed } }), { platform: "ios" })), ["aasa-mixed-format"]);
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ [cdnUrl]: { status: 404 } }), { platform: "ios" })), ["aasa-cdn-stale"]);
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ [cdnUrl]: { status: 200, body: { applinks: { details: [] } } } }), { platform: "ios" })), ["aasa-cdn-stale"]);
    const dev = await doctor({ ios: { associatedDomains: [`applinks:${HOST}?mode=developer`] } }, healthyRoutes({ [cdnUrl]: { status: 404 } }), { platform: "ios" });
    assert.deepEqual(ids(dev), ["ios-developer-mode"]);
  });

  it("reports missing and unverified Android intent filters", async () => {
    assert.deepEqual(ids(await doctor({ android: { intentFilters: [] } }, healthyRoutes(), { platform: "android" })), ["android-no-intent-filter"]);
    const noVerify = [{ action: "VIEW", data: [{ scheme: "https", host: HOST }], category: ["BROWSABLE", "DEFAULT"] }];
    assert.deepEqual(ids(await doctor({ android: { intentFilters: noVerify } }, healthyRoutes(), { platform: "android" })), ["android-no-autoverify"]);
  });

  it("warns about an extra host that serves no assetlinks.json", async () => {
    const filters = [
      { action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: HOST }, { scheme: "https", host: "www.acme.example" }], category: ["BROWSABLE", "DEFAULT"] },
    ];
    assert.deepEqual(ids(await doctor({ android: { intentFilters: filters } }, healthyRoutes(), { platform: "android" })), ["android-extra-host"]);
  });

  it("reports assetlinks.json fetch problems like the AASA's", async () => {
    const url = `https://${HOST}/.well-known/assetlinks.json`;
    const run = (route: Route) => doctor({}, healthyRoutes({ [url]: route }), { platform: "android" });
    assert.deepEqual(ids(await run({ status: 302 })), ["assetlinks-redirect"]);
    assert.deepEqual(ids(await run({ status: 404, body: { error: "No entry found" } })), ["assetlinks-not-configured"]);
    assert.deepEqual(ids(await run({ status: 200, body: "not json" })), ["assetlinks-unreachable"]);
  });

  it("reports a missing package, a missing local key and Google's verdict", async () => {
    const url = `https://${HOST}/.well-known/assetlinks.json`;
    const other = [{ ...ASSETLINKS[0], target: { ...ASSETLINKS[0]!.target, package_name: "com.other" } }];
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ [url]: { status: 200, body: other } }), { platform: "android" })), ["assetlinks-package-missing"]);
    const otherKey = [{ ...ASSETLINKS[0], target: { ...ASSETLINKS[0]!.target, sha256_cert_fingerprints: ["11:22"] } }];
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ [url]: { status: 200, body: otherKey } }), { platform: "android" })), ["assetlinks-fingerprint-missing"]);
    assert.deepEqual(ids(await doctor({}, healthyRoutes({ "https://digitalassetlinks.googleapis.com/": { status: 200, body: {} } }), { platform: "android" })), ["dal-not-linked"]);
  });

  it("reports a missing SDK and missing credentials", async () => {
    const report = await doctor({ deps: { expo: "54.0.0" }, env: "" }, healthyRoutes(), { offline: true });
    assert.deepEqual(ids(report), ["sdk-missing", "sdk-credentials-missing"]);
  });

  it("reports a placeholder host from the docs", async () => {
    const report = await doctor({ ios: { associatedDomains: ["applinks:<your-org>.godetour.link"] } }, healthyRoutes(), { platform: "ios" });
    assert.deepEqual(ids(report), ["host-placeholder"]);
  });

  it("compares the hosts with the App's link host when logged in", async () => {
    const saved = globalThis.fetch;
    const whoami = { app: { id: "app", name: "Acme" }, organization: { id: "o", name: "Acme", subdomain: "acme" }, actor: { kind: "cli" } };
    try {
      globalThis.fetch = fakeFetch({ "https://": { status: 200, body: { ...whoami, linkHost: "links.acme.example" } } });
      const mismatch = await doctor({}, healthyRoutes(), { offline: false, platform: "ios", auth: { appId: "app", cliApiKey: "k" } });
      assert.deepEqual(ids(mismatch), ["host-mismatch"]);
      globalThis.fetch = fakeFetch({ "https://": { status: 200, body: whoami } });
      const older = await doctor({}, healthyRoutes(), { platform: "ios", auth: { appId: "app", cliApiKey: "k" } });
      assert.deepEqual(ids(older), []);
      assert.ok(older.skipped.some((item) => item.includes("does not report it")));
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("reports a pending custom domain and the org host it replaced as info", async () => {
    const saved = globalThis.fetch;
    const domain = "links.acme.example";
    const org = { app: { id: "app", name: "Acme" }, organization: { id: "o", name: "Acme", subdomain: "acme" }, actor: { kind: "cli" } };
    const bothHosts: AppOverrides = {
      ios: { associatedDomains: [`applinks:${HOST}`, `applinks:${domain}`] },
      android: {
        intentFilters: [
          { action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: HOST }, { scheme: "https", host: domain }], category: ["BROWSABLE", "DEFAULT"] },
        ],
      },
    };
    const auth = { appId: "app", cliApiKey: "k" };
    const moved = { applinks: { apps: [], details: [] } };
    try {
      globalThis.fetch = fakeFetch({ "https://": { status: 200, body: { ...org, linkHost: HOST, customDomain: { domain, status: "pending" } } } });
      const pending = await doctor(bothHosts, healthyRoutes(), { auth });
      assert.deepEqual(ids(pending), ["custom-domain-pending"]);
      assert.equal(pending.ok, true);

      globalThis.fetch = fakeFetch({ "https://": { status: 200, body: { ...org, linkHost: domain, customDomain: { domain, status: "active" } } } });
      const routes = healthyRoutes({
        [`https://${HOST}/.well-known/apple-app-site-association`]: { status: 200, body: moved },
        [`https://${HOST}/.well-known/assetlinks.json`]: { status: 200, body: [] },
        [`https://${domain}/.well-known/apple-app-site-association`]: { status: 200, body: AASA },
        [`https://app-site-association.cdn-apple.com/a/v1/${domain}`]: { status: 200, body: AASA },
        [`https://${domain}/.well-known/assetlinks.json`]: { status: 200, body: ASSETLINKS },
      });
      const active = await doctor(bothHosts, routes, { auth });
      assert.deepEqual(ids(active), ["custom-domain-old-host"]);
      assert.equal(active.ok, true);

      globalThis.fetch = fakeFetch({ "https://": { status: 200, body: { ...org, linkHost: HOST, customDomain: { domain, status: "pending" } } } });
      assert.deepEqual(ids(await doctor({}, healthyRoutes(), { auth })), ["custom-domain-missing"]);
    } finally {
      globalThis.fetch = saved;
    }
  });
});
