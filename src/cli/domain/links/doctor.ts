import type { DashboardAuth } from "../../../dashboardApi";
import type { ExecFn } from "../../../mcp/device";
import { getWhoAmI, type AppCustomDomain } from "../dashboard";
import type { DoctorCheck } from "../doctor";
import { detailMatchesUrl, findAppDetails, parseAasa, type Aasa } from "./aasa";
import { readFingerprints } from "./fingerprint";
import {
  androidHosts,
  iosHosts,
  isWebLinkFilter,
  parseAssociatedDomain,
  type AppProject,
} from "./project";
import {
  checkDigitalAssetLink,
  fetchAppleCdnAasa,
  fetchWellKnown,
  parseAssetLinks,
  type WellKnownResult,
} from "./well-known";

export type LinksPlatform = "ios" | "android";

export type LinksDoctorOptions = {
  project: AppProject;
  url?: string;
  platform?: LinksPlatform;
  offline?: boolean;
  auth?: DashboardAuth;
  fetchImpl?: typeof fetch;
  exec: ExecFn;
  home?: string;
};

export type LinksDoctorReport = {
  ok: boolean;
  checks: DoctorCheck[];
  hosts: string[];
  /** Checks that did not run, and why: offline, no login, or an older dashboard. */
  skipped: string[];
};

const DASHBOARD_IOS = "Dashboard › App configuration › iOS (Bundle ID and Team ID)";
const DASHBOARD_ANDROID = "Dashboard › App configuration › Android (Package Name and SHA-256 certificates)";
const DASHBOARD_CUSTOM_DOMAIN = "Dashboard › Settings › Custom domain";

/** A host copied from the docs and never filled in, e.g. `<your-org>.godetour.link`. */
export function isPlaceholderHost(host: string): boolean {
  return /[<>{}\s]|your-org|example\.com$/i.test(host);
}

function isDetourHost(host: string, linkHost?: string): boolean {
  return host === linkHost || /(^|\.)godetour\.link$/i.test(host);
}

/** The checks shared by both files: redirect, Detour's "no App" 404, any other failure. */
function fetchProblems(result: WellKnownResult, prefix: "aasa" | "assetlinks", host: string, file: string): DoctorCheck[] {
  if (result.status !== null && result.status >= 300 && result.status < 400) {
    return [
      {
        id: `${prefix}-redirect`,
        level: "error",
        message: `${result.url} redirects (${result.status}${result.location ? ` to ${result.location}` : ""}). ${prefix === "aasa" ? "Apple" : "Android"} does not follow redirects.`,
        fix: `Serve ${file} directly from ${host}, with status 200.`,
      },
    ];
  }
  if (result.status === 404 && result.detourNoEntry) {
    return [
      {
        id: `${prefix}-not-configured`,
        level: "error",
        message: `Detour has no App for ${host}, so ${file} is not served there.`,
        fix: `Use the host shown in Dashboard › Link settings, and fill in ${prefix === "aasa" ? DASHBOARD_IOS : DASHBOARD_ANDROID}.`,
      },
    ];
  }
  if (result.status !== 200 || result.json === undefined) {
    const what = result.status === null ? `could not be fetched (${result.error ?? "network error"})` : result.status === 200 ? `is not JSON` : `answered ${result.status}`;
    return [
      {
        id: `${prefix}-unreachable`,
        level: "error",
        message: `${result.url} ${what}.`,
        fix: isDetourHost(host) ? "Check the host for typos; Detour serves this file for every configured App." : `Serve ${file} at ${result.url} with status 200 and a JSON body, for any User-Agent.`,
      },
    ];
  }
  return [];
}

function sameJson(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, canonical(v)]))
        : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Hosts a move to a custom domain leaves without the App's files, each skipped with an info check saying why. */
function customDomainChecks(hosts: string[], linkHost: string, customDomain: AppCustomDomain): { checks: DoctorCheck[]; moving: Set<string> } {
  const domain = customDomain.domain.toLowerCase();
  const moving = new Set<string>();
  const checks: DoctorCheck[] = [];
  if (customDomain.status === "inactive") {
    checks.push({
      id: "custom-domain-inactive",
      level: "warn",
      message: `${domain} is assigned to the App but does not serve: its DNS no longer points at Detour, or the plan no longer includes custom domains.`,
      fix: `Check the domain in ${DASHBOARD_CUSTOM_DOMAIN}.`,
    });
  } else if (customDomain.status === "pending" && hosts.length > 0 && !hosts.includes(domain)) {
    checks.push({
      id: "custom-domain-missing",
      level: "warn",
      message: `The App is moving to ${domain}, which waits for DNS, but the app is set up only for ${hosts.join(", ")}. Builds without it stop opening links once the domain serves.`,
      fix: `Add ${domain} next to ${linkHost} in the app's associated domains and intent filters.`,
    });
  } else if (customDomain.status === "pending") {
    moving.add(domain);
    checks.push({
      id: "custom-domain-pending",
      level: "info",
      message: `${domain} waits for DNS, so it serves no AASA or assetlinks.json yet; the App's links stay on ${linkHost} until then.`,
      fix: `Keep both hosts, so this build opens links after the move. Android 11 and lower verify App Links only once ${domain} serves.`,
    });
  } else {
    for (const host of hosts.filter((h) => h !== domain && isDetourHost(h))) {
      moving.add(host);
      checks.push({
        id: "custom-domain-old-host",
        level: "info",
        message: `The App's links moved to ${domain}, so ${host} no longer serves this app's AASA and assetlinks.json entries.`,
        fix: `Remove ${host} from the associated domains and intent filters in the next build: on Android 11 and lower it stops ${domain} from verifying.`,
      });
    }
  }
  return { checks, moving };
}

async function iosChecks(opts: LinksDoctorOptions, url: URL | undefined, skipped: string[], moving: Set<string>): Promise<DoctorCheck[]> {
  const ios = opts.project.ios;
  const checks: DoctorCheck[] = [];
  const domainsFile = ios?.sources.associatedDomains;
  const entries = (ios?.associatedDomains ?? []).map(parseAssociatedDomain).filter((entry) => entry.service === "applinks");
  if (!ios || entries.length === 0) {
    return [
      {
        id: "ios-no-associated-domains",
        level: "error",
        message: "The app has no applinks: entry, so iOS never opens Universal Links in it.",
        ...(domainsFile ? { file: domainsFile } : {}),
        fix:
          opts.project.kind === "expo"
            ? 'Add the entry from Dashboard › App configuration to app.json: "ios": { "associatedDomains": ["applinks:<your-org>.godetour.link"] }.'
            : "Add the Associated Domains capability with applinks:<your-org>.godetour.link (Xcode › Signing & Capabilities).",
      },
    ];
  }
  for (const entry of entries) {
    if (entry.port) {
      checks.push({
        id: "ios-domain-port",
        level: "error",
        message: `applinks:${entry.host}:${entry.port} has a port; iOS ignores entries with ports.`,
        ...(domainsFile ? { file: domainsFile } : {}),
        fix: `Use applinks:${entry.host}.`,
      });
    }
    if (entry.mode === "developer") {
      checks.push({
        id: "ios-developer-mode",
        level: "warn",
        message: `applinks:${entry.host}?mode=developer bypasses Apple's CDN; it works only in development-signed builds.`,
        ...(domainsFile ? { file: domainsFile } : {}),
        fix: "Remove ?mode=developer before a TestFlight or App Store build.",
      });
    }
  }
  if (!ios.bundleId) {
    checks.push({
      id: "ios-bundle-id-unknown",
      level: "warn",
      message: "No bundle ID was found, so the AASA could not be checked for this app.",
      fix: opts.project.kind === "expo" ? 'Set "ios.bundleIdentifier" in app.json.' : "Check PRODUCT_BUNDLE_IDENTIFIER in the Xcode project.",
    });
  }

  if (opts.offline) {
    skipped.push("AASA and Apple CDN checks (offline)");
    if (!ios.teamId) checks.push(teamUnknown(opts.project.kind));
    return checks;
  }

  let teamFromAasa: string | undefined;
  for (const host of iosHosts(ios).filter((h) => !isPlaceholderHost(h) && !moving.has(h))) {
    const origin = await fetchWellKnown(host, "apple-app-site-association", opts.fetchImpl);
    const problems = fetchProblems(origin, "aasa", host, "apple-app-site-association");
    checks.push(...problems);
    if (problems.length > 0) continue;
    const aasa = parseAasa(origin.json);
    if (!aasa) {
      checks.push({ id: "aasa-unreachable", level: "error", message: `${origin.url} has no applinks.details.`, fix: "Serve an applinks section." });
      continue;
    }
    if (aasa.mixedFormat) {
      checks.push({
        id: "aasa-mixed-format",
        level: "warn",
        message: `${origin.url} mixes appID/paths with appIDs/components; iOS 13+ reads only components when both are present.`,
      });
    }
    if (ios.bundleId) {
      const details = findAppDetails(aasa, ios.bundleId, ios.teamId);
      const anyTeam = ios.teamId ? findAppDetails(aasa, ios.bundleId) : details;
      if (!ios.teamId && details[0]) teamFromAasa = details[0].appIDs.find((id) => id.endsWith(`.${ios.bundleId}`))?.split(".")[0];
      if (details.length === 0) {
        checks.push(appMissing(aasa, host, ios.bundleId, ios.teamId, anyTeam.length > 0));
      } else if (url && url.host.toLowerCase() === host && !details.some((detail) => detailMatchesUrl(detail, url))) {
        checks.push({
          id: "aasa-path-unmatched",
          level: "error",
          message: `${url.pathname} matches none of the paths the AASA lists for this app, so iOS opens it in Safari.`,
          fix: `Use a link under the App's path (${details.flatMap((d) => d.paths ?? []).slice(0, 2).join(", ") || "see Dashboard › Link settings"}).`,
        });
      }
    }
    if (entries.some((entry) => entry.host === host && entry.mode === "developer")) continue;
    const cdn = await fetchAppleCdnAasa(host, opts.fetchImpl);
    if (cdn.status !== 200 || cdn.json === undefined) {
      checks.push({
        id: "aasa-cdn-stale",
        level: "warn",
        message: `Apple's CDN has no copy of the AASA for ${host} yet (${cdn.status ?? cdn.error}); devices fetch through it.`,
        fix: "Wait: Apple's CDN usually picks the file up within 24 hours. Use ?mode=developer in development builds meanwhile.",
      });
    } else if (!sameJson(cdn.json, origin.json)) {
      checks.push({
        id: "aasa-cdn-stale",
        level: "warn",
        message: `Apple's CDN still serves an older AASA for ${host} than Detour does.`,
        fix: "Wait: Apple's CDN usually refreshes within 24 hours, and devices about weekly. Reinstalling the app makes a device fetch again.",
      });
    }
  }
  if (!ios.teamId) checks.push(teamUnknown(opts.project.kind, teamFromAasa));
  return checks;
}

function teamUnknown(kind: AppProject["kind"], served?: string): DoctorCheck {
  return {
    id: "ios-team-id-unknown",
    level: "warn",
    message: `The project names no Team ID, so Xcode signs with the Mac's default team${served ? `; the AASA expects ${served}` : ""}.`,
    fix:
      kind === "expo"
        ? 'Set "ios.appleTeamId" in app.json, or check with `links doctor <url> --device` on a simulator.'
        : "Set DEVELOPMENT_TEAM in the Xcode project, or check with `links doctor <url> --device` on a simulator.",
  };
}

function appMissing(aasa: Aasa, host: string, bundleId: string, teamId: string | undefined, otherTeam: boolean): DoctorCheck {
  const served = aasa.details.flatMap((detail) => detail.appIDs);
  const dashboardIncomplete = served.some((id) => id.startsWith("null.") || id.endsWith(".null"));
  return {
    id: "aasa-app-missing",
    level: "error",
    message: dashboardIncomplete
      ? `The AASA for ${host} lists ${served.join(", ")}: the dashboard is missing the Team ID or the Bundle ID.`
      : `The AASA for ${host} has no entry for ${teamId ? `${teamId}.` : ""}${bundleId}${otherTeam ? " (it lists this bundle ID under another Team ID)" : ""}; it lists ${served.join(", ") || "no apps"}.`,
    fix: `Make ${DASHBOARD_IOS} match the app: ${teamId ?? "<Team ID>"} and ${bundleId}.`,
  };
}

async function androidChecks(opts: LinksDoctorOptions, skipped: string[], moving: Set<string>, linkHost?: string): Promise<DoctorCheck[]> {
  const android = opts.project.android;
  const checks: DoctorCheck[] = [];
  const file = android?.sources.intentFilters;
  const webFilters = (android?.intentFilters ?? []).filter(isWebLinkFilter);
  if (!android || webFilters.length === 0) {
    return [
      {
        id: "android-no-intent-filter",
        level: "error",
        message: "No intent filter takes https links with VIEW, BROWSABLE and DEFAULT, so Android never opens App Links in the app.",
        ...(file ? { file } : {}),
        fix: "Copy the intent filter from Dashboard › App configuration › Android; do not write it by hand.",
      },
    ];
  }
  if (!webFilters.some((filter) => filter.autoVerify)) {
    checks.push({
      id: "android-no-autoverify",
      level: "error",
      message: 'No https intent filter has android:autoVerify="true", so Android never verifies the link host and shows a chooser or the browser.',
      ...(file ? { file } : {}),
      fix: opts.project.kind === "expo" ? 'Add "autoVerify": true to the intent filter in app.json.' : 'Add android:autoVerify="true" to the <intent-filter>.',
    });
  }

  const hosts = androidHosts(android).filter((h) => !isPlaceholderHost(h) && !moving.has(h));
  if (opts.offline) {
    skipped.push("assetlinks.json and Digital Asset Links checks (offline)");
    return checks;
  }

  const report = await readFingerprints({ project: opts.project, exec: opts.exec, ...(opts.home ? { home: opts.home } : {}) });
  checks.push(...report.checks.filter((check) => check.id === "jdk-missing"));
  const local = report.fingerprints;

  for (const host of hosts) {
    const result = await fetchWellKnown(host, "assetlinks.json", opts.fetchImpl);
    const problems = fetchProblems(result, "assetlinks", host, "assetlinks.json");
    if (problems.length > 0) {
      const detour = isDetourHost(host, linkHost);
      if (!detour && hosts.length > 1) {
        checks.push({
          id: "android-extra-host",
          level: "warn",
          message: `The intent filters also list ${host}, which serves no assetlinks.json. On Android 11 and lower, one host that fails verification stops every host from verifying.`,
          ...(file ? { file } : {}),
          fix: `Remove ${host} from the intent filters, or serve assetlinks.json there.`,
        });
      } else {
        checks.push(...problems);
      }
      continue;
    }
    if (!android.packageName) continue;
    const statement = parseAssetLinks(result.json).find((entry) => entry.packageName === android.packageName);
    if (!statement) {
      checks.push({
        id: "assetlinks-package-missing",
        level: "error",
        message: `${result.url} has no entry for ${android.packageName}; it lists ${parseAssetLinks(result.json).map((e) => e.packageName).join(", ") || "no apps"}.`,
        fix: `Set the Package Name in ${DASHBOARD_ANDROID} to ${android.packageName}.`,
      });
      continue;
    }
    for (const fingerprint of local) {
      if (statement.fingerprints.includes(fingerprint.sha256)) continue;
      checks.push({
        id: "assetlinks-fingerprint-missing",
        level: "warn",
        message: `${result.url} does not list ${fingerprint.sha256}, the key that signs ${fingerprint.signs[0] ?? "local builds"}; those builds open links in the browser.`,
        fix: `Add it under ${fingerprint.dashboardField === "production_certificate" ? "Production certificate" : "Debug Certificates"} in ${DASHBOARD_ANDROID}, or run \`links fingerprint --push\`.`,
      });
    }
    const probe = local.find((f) => statement.fingerprints.includes(f.sha256))?.sha256 ?? statement.fingerprints[0];
    if (probe) {
      const verdict = await checkDigitalAssetLink(host, android.packageName, probe, opts.fetchImpl);
      if (!verdict.linked) {
        checks.push({
          id: "dal-not-linked",
          level: "warn",
          message: `Google's Digital Asset Links API does not link ${android.packageName} (${probe.slice(0, 11)}…) to ${host}${verdict.error ? `: ${verdict.error}` : ""}.`,
          fix: "Google caches this for up to an hour after a dashboard change; check again later.",
        });
      }
    }
  }
  return checks;
}

function sdkChecks(project: AppProject): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const rn = project.kind === "expo" || project.kind === "react-native";
  if (!project.sdk) {
    checks.push({
      id: "sdk-missing",
      level: "warn",
      message: "No Detour SDK is a dependency, so links open the app but nothing reads them.",
      fix: rn ? "npm install @swmansion/react-native-detour" : "Install the Detour SDK for this platform (see the Detour docs, SDK installation).",
    });
  }
  if (rn && (!project.detourEnv.appId || !project.detourEnv.apiKey)) {
    const missing = [!project.detourEnv.appId && "EXPO_PUBLIC_DETOUR_APP_ID", !project.detourEnv.apiKey && "EXPO_PUBLIC_DETOUR_API_KEY"].filter(Boolean).join(" and ");
    checks.push({
      id: "sdk-credentials-missing",
      level: "warn",
      message: `No .env file sets ${missing}.`,
      fix: "Copy them from Dashboard › API configuration into .env (or the build's env, e.g. eas.json).",
    });
  }
  return checks;
}

/** Compares the app's local link config with what its hosts serve. It reports; it never edits. */
export async function runLinksDoctor(opts: LinksDoctorOptions): Promise<LinksDoctorReport> {
  const skipped: string[] = [];
  const checks: DoctorCheck[] = [...opts.project.checks];
  const wantIos = opts.platform !== "android";
  const wantAndroid = opts.platform !== "ios";
  const hasIos = Boolean(opts.project.ios) || opts.project.kind === "ios";
  const hasAndroid = Boolean(opts.project.android) || opts.project.kind === "android";
  const hosts = [
    ...new Set([...(wantIos && opts.project.ios ? iosHosts(opts.project.ios) : []), ...(wantAndroid && opts.project.android ? androidHosts(opts.project.android) : [])]),
  ];

  for (const host of hosts.filter(isPlaceholderHost)) {
    checks.push({
      id: "host-placeholder",
      level: "error",
      message: `${host} is a placeholder from the docs, not the App's link host.`,
      fix: "Replace it with the host from Dashboard › Link settings (e.g. acme.godetour.link) in every associated domain and intent filter.",
    });
  }

  let url: URL | undefined;
  if (opts.url) {
    try {
      url = new URL(opts.url);
    } catch {
      throw new Error(`Not a URL: ${opts.url}`);
    }
    if (!hosts.includes(url.host.toLowerCase())) {
      checks.push({
        id: "url-host-unknown",
        level: "error",
        message: `${url.host} is not among the app's link hosts (${hosts.join(", ") || "none"}), so the link opens in the browser.`,
        fix: "Use a link on the host from Dashboard › Link settings, or add that host to the app's config.",
      });
    }
  }

  let linkHost: string | undefined;
  let moving = new Set<string>();
  if (opts.offline) {
    skipped.push("dashboard link host (offline)");
  } else if (!opts.auth?.cliApiKey || !opts.auth.appId) {
    skipped.push("dashboard link host (not logged in)");
  } else {
    const whoami = await getWhoAmI(opts.auth);
    linkHost = whoami.linkHost;
    if (!whoami.loggedIn || whoami.error) skipped.push(`dashboard link host (${whoami.error ?? "the CLI Key was rejected"})`);
    else if (!linkHost) skipped.push("dashboard link host (this dashboard does not report it)");
    else if (hosts.length > 0 && !hosts.includes(linkHost.toLowerCase())) {
      checks.push({
        id: "host-mismatch",
        level: "error",
        message: `The App's links use ${linkHost}, but the app is set up for ${hosts.join(", ")}.`,
        fix: `Use ${linkHost} in the app's associated domains and intent filters.`,
      });
    }
    if (linkHost && whoami.customDomain) {
      const transition = customDomainChecks(hosts, linkHost.toLowerCase(), whoami.customDomain);
      checks.push(...transition.checks);
      moving = transition.moving;
    }
  }

  if (wantIos && (hasIos || opts.platform === "ios")) checks.push(...(await iosChecks(opts, url, skipped, moving)));
  if (wantAndroid && (hasAndroid || opts.platform === "android")) checks.push(...(await androidChecks(opts, skipped, moving, linkHost)));
  checks.push(...sdkChecks(opts.project));

  return { ok: !checks.some((check) => check.level === "error"), checks, hosts, skipped };
}
