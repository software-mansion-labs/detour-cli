# Plan: `links` commands in the CLI and the MCP server

Add a `links` command group for Detour links: short links and their stats, a check of the local deep-link
config against the AASA and `assetlinks.json` Detour serves, Android signing fingerprints, and a test on a
device or simulator. Each command has an MCP **twin**. Work through the milestones in order. Each one ends
on a **Done** you can check.

Two repos are involved: this one and `detour-website` (branch `darwin-integration-v2`). The backend
milestone is one PR there. M1, M2 and M4 do not depend on it.

## Status

Every milestone is implemented: B1–B5 on `detour-website` branch `feat/links-cli-auth`, M1–M6 on this repo's
branch `feat/links`. Where the code differs from the text below, the code is right:

- `links fingerprint` returns one entry per key, `{ sha256, dashboardField, signs, sources[] }`: two sources
  that share a key share an entry. `./gradlew signingReport` runs only with `--gradle`, as it can take minutes.
- `assetlinks-fingerprint-missing` is a `warn`: the missing key is usually a debug key, and release builds may
  still verify.
- Checks found while building, now in the catalogue: `host-placeholder`, `url-host-unknown`,
  `ios-bundle-id-unknown`, `project-debug-keystore-missing`, and the `device-*` checks.
- On Android, `pm get-app-links` prints the installed app's `Signatures`, so `--device` reads the key from there
  and pulls the APK only when that line is missing. When a permission prompt covers the app, `am start -W`
  names the prompt, so the probe reads the top task's package from `dumpsys activity activities`.
- The `--debug-link` report has its own `Activity:` lines, so the probe reads the last `package/activity` one.

## Ground rules

These apply to every milestone.

- **Twin.** Every command has exactly one MCP tool, and the tool returns the exact object the command
  prints with `--json`. Follow the existing layout:
  - logic in `src/cli/domain/links/`;
  - the command in `src/cli/commands/links-*.ts`;
  - a `handle…` function in `src/cli/mcp/handlers.ts`;
  - `registerTool` in `src/cli/mcp/server.ts`;
  - the name in `MCP_TOOL_NAMES`;
  - one line in the tool list in `mcpInstructions`.
- **Unbound.** Links tools must work when there is no `detour-experiments.config.json`, so they never
  call `requireConfig`. One function, `resolveLinksTarget`, picks the App ID in this order: `--app-id`,
  then the bound config's `appId`, then `EXPO_PUBLIC_DETOUR_APP_ID`, then the only stored App. With
  several stored Apps and none chosen, it fails and names them. It takes the project directory from
  `--cwd`, or from the MCP argument `projectDir`, and falls back to the process's working directory.
- **Findings.** Diagnostics reuse `DoctorCheck` (`{ id, level, message, fix? }` from
  `src/cli/domain/doctor.ts`). Ids are kebab-case, stable, and listed in the catalogue at the end of
  this file. Any `error` sets exit code 1. Keep the links checks apart from the experiments `doctor`:
  that one needs the config and a tsconfig. Share only the type and the human-readable output: move the
  printing loop out of `runDoctorCommand` (`src/cli/commands/doctor.ts`) into an exported `renderChecks`.
- **Writes.** A command that changes dashboard state asks for confirmation unless `--yes` is passed. Its
  MCP description tells the agent to confirm with the developer first.
- **Secrets.** MCP tools take no passwords and no keys as arguments. Anything that needs a keystore
  password is CLI-only.
- **Injection.** Network and process calls go through injected `fetch` and `ExecFn` (`src/mcp/device.ts`),
  so tests touch neither the network nor a device.
- **Tests.** `npm test` loads `__tests__/fixtures/isolate-home.ts`, which is not in the tree. Create it
  first: it points `HOME` and `XDG_CONFIG_HOME` at a temporary directory. Put links tests under
  `__tests__/links/`.
- **Comments** follow `AGENTS.md`.

## Decisions

The default applies unless the developer chooses otherwise.

- **D1 Command name (decided).** The package is `@swmansion/detour-cli` and its only bin is `detour`, so every
  command is `detour …` (`detour links doctor`). detour-website's `CLI_PACKAGE` and `CLI_BINARY` say the same.
  File and directory names keep `detour-experiments`: the config file, `~/.config/detour-experiments`, and the
  MCP server's key in editor configs.
- **D2 Short-link delete.** The API has no delete: the dashboard deletes through the browser Supabase
  client. Default: add `DELETE` in B2 and ship `links delete` once it exists.
- **D3 Paid stats.** `/api/analytics/stats` with `type=links` or `type=events` returns 402 on the free
  plan. Default: the CLI shows that as a plan message with the billing URL, not as a failure.

## B. Backend (`detour-website`, one PR on top of `darwin-integration-v2`)

- **B1 CLI Keys on the link routes.** The routes and where their auth sits today:
  - `/api/manage/short-links`: `extractSecretKeyAuth`, `route.ts:46-62`;
  - `/api/manage/links`: inline auth, `route.ts:12-22`;
  - `/api/analytics/stats`: `route.ts:94`.

  All three accept only the Secret Key. Change them to use `authenticateApiKey(..., ["secret", "cli"])`:
  1. Make `decideActorAccess` (`lib/services/experimentsService/experimentsActor.ts`) take a
     `canWrite(role)` predicate instead of calling `canManageExperiments` itself.
  2. Move `identify` and the role lookup out of `resolveExperimentsActor` into
     `resolveAppActor(request, allow, canWrite)`.
  3. `resolveExperimentsActor` becomes `resolveAppActor` plus its plan gate. The link routes call
     `resolveAppActor` with `canManageShortLinks`.

  Writes (POST, PATCH, DELETE) need `canWrite`. Reads need any role. Keep the current error bodies
  (`{ error, code }`) and rate limits. (The `canUseExperiments` gate is `true` on every plan today,
  `planFeatures.ts:57,78`, so it blocks no one now. It still must not gate links.)
- **B2 Delete.** `DELETE /api/manage/short-links?id=<uuid>` with B1 auth and `canManageShortLinks`.
  Delete only within the App (`.eq("app_id")`).
- **B3 Link host in whoami.** `/api/experiments/whoami` gains `linkHost`, computed with `resolveLinkHost`
  (`lib/services/cliAuthService/cliAppsServerService.ts:128-138`): custom domain, else
  `<subdomain>.godetour.link`. `links doctor` checks the local hosts against it.
- **B4 Signing identity for CLI Keys.** Add `PATCH /api/manage/signing-identity`: the same body and
  response as `/api/cli/apps/[appId]/signing-identity`, which takes only an eas-cli device code. It
  calls `updateAppSigningIdentity`, with B1 auth and `canManageApps`. Two behaviours to keep: Team ID,
  bundle ID and package name are filled only when empty, and `productionCertificate` always overwrites.
- **B5 Copy.** These strings speak only of Experiments; mention links too:
  - `components/applications/ApiConfiguration/CliKeysCard.tsx:90-92`;
  - `components/experiments/cliLogin/CliLoginSection.tsx:86, 91-95, 104-105`;
  - `CliLoginInvalidCallback.tsx:16`.

  In `lib/experiments/cliCommands.ts`, set `CLI_PACKAGE = "@swmansion/detour-cli"` and `CLI_BINARY = "detour"` (D1).

**Done:** route tests show that on each B1 route:
- a CLI Key of an owner or admin gets 200 on reads and writes;
- a CLI Key of a member gets 200 on reads and 403 on writes;
- a Publishable Key gets 401.

B3 returns a custom domain when one is set.

## M1. `links fingerprint`

Prints Android SHA-256 fingerprints in the dashboard's format (uppercase, colon-separated) and says which
builds each key signs. It comes first because `links doctor` compares these fingerprints with
`assetlinks.json`.

- **CLI:** `links fingerprint [--apk <file>] [--keystore <file> --alias <a> --storepass <p>]
  [--variant <name>] [--push [--production]] [--cwd] [--json]`.
- **MCP:** `get_signing_fingerprints { projectDir?, apk? }`. There is no keystore password and no push in
  MCP. Pushing is CLI-only (Secrets rule).

Sources, read in this order. Each one's "signs" text is taken from the table in
`detour/docs/src/content/docs/platform/fundamentals/universal-app-links.mdx:186-318`.

| Source | How it is read | Signs |
| --- | --- | --- |
| `android/app/debug.keystore` | `keytool -list -v -storepass android` | `expo run:android`, `react-native run-android`, EAS `withoutCredentials` |
| `~/.android/debug.keystore` | same | Flutter and native Android debug builds |
| `./gradlew signingReport` | parse each variant's `SHA-256:` block | the key every variant actually uses, including a `release` still on the debug config |
| `--keystore` | `keytool` with the given alias and password | the developer's release keystore |
| `--apk` | `apksigner verify --print-certs`, or `keytool -printcert -jarfile` for `.aab` | that file |

Each result is `{ source, path?, variant?, sha256, signs: string[], dashboardField }`. `dashboardField` is
`debug_certificates` or `production_certificate`, matching the Android form in the dashboard.

Two keys cannot be read locally. Report them as `{ source, where }` without a fingerprint:
- EAS: `eas credentials -p android`;
- Play App Signing: Play Console › Protected with Play › Manage Play app signing › App signing key
  certificate. This is not the upload key.

Some keys may share a fingerprint, as with legacy Play apps that use one key for both. Compare the
fingerprints instead of assuming they differ.

- Normalize every fingerprint to 32 uppercase hex octets joined by colons. Drop SHA-1.
- A missing `keytool` gives the check `jdk-missing` with a fix.
- Look for `apksigner` on `PATH`, then in `$ANDROID_HOME/build-tools/*/`.
- `--push` (after B4) asks for confirmation:
  - it sends local fingerprints as `certificateFingerprints`;
  - it sends `productionCertificate` only with `--production` and exactly one fingerprint;
  - it prints the `missing` list the endpoint returns.

**Done:**
- normalization tests cover `keytool`, `signingReport` and `apksigner` output;
- on a project with `android/app/debug.keystore`, the printed fingerprint equals what
  `keytool -list -v` shows for that file;
- the command's `--json` and the MCP tool return the same object.

## M2. `links doctor`

Compares the local deep-link config with the files Detour serves. The AASA and `assetlinks.json` are
public, so only the dashboard check needs a login.

- **CLI:** `links doctor [url] [--platform ios|android] [--offline] [--cwd] [--json]`. With a `url`, it
  also checks that path against the AASA patterns.
- **MCP:** `run_links_doctor { projectDir?, url?, platform?, offline? }`.
- **Payload:** `{ ok, project: { kind, ios?, android? }, hosts: string[], checks: DoctorCheck[] }`.

Build these pieces in `src/cli/domain/links/`:

- **`project.ts`** detects the project kind and reads the **app identity**.
  - Kinds and how to recognize them:
    - Expo: `app.json` or `app.config.*`;
    - bare React Native: `ios/` and `android/` plus a `react-native` dependency;
    - native iOS: an `*.xcodeproj`;
    - native Android: `settings.gradle*`;
    - Flutter: `pubspec.yaml`, then read `ios/Runner` and `android/app` like native.
  - Expo fields: `ios.bundleIdentifier`, `ios.appleTeamId`, `ios.associatedDomains`, `android.package`,
    `android.intentFilters`, and `appleTeamId` in `eas.json` build profiles. For `app.config.js`/`.ts`,
    run `npx expo config --json --type public` when Expo is installed. Otherwise use `app.json` and
    report `expo-config-dynamic`.
  - Native fields: `com.apple.developer.associated-domains` in `*.entitlements`;
    `PRODUCT_BUNDLE_IDENTIFIER` and `DEVELOPMENT_TEAM` for the Release configuration in
    `project.pbxproj`; `<intent-filter>` elements in `AndroidManifest.xml`; `applicationId` in
    `build.gradle*`.
  - Every value carries the file it came from, so a `fix` can name that file.
- **`well-known.ts`** fetches `https://<host>/.well-known/<file>` with `redirect: "manual"` and a random
  User-Agent, and returns `{ status, location?, json? }`. It also fetches Apple's CDN copy
  (`https://app-site-association.cdn-apple.com/a/v1/<host>`) and Google's Digital Asset Links
  `assetlinks:check`, which needs no key.
- **`aasa.ts`** parses both AASA formats: legacy `appID` + `paths`, which Detour serves today, and
  `appIDs` + `components`. It matches a path against `paths` patterns, including `NOT `, `*` and `?`.
  The docs describe `appIDs` (`universal-app-links.mdx:123-135`) while the server serves `appID`, so
  test both.

The checks are listed in the catalogue below. Fingerprints come from M1. `--offline` skips every check
that needs the network and reports which ones it skipped. Without credentials, the `host-mismatch`
check reports that it was skipped rather than failing. It needs B3.

**Done:**
- for every check id in the catalogue there is a fixture test where it fires and one where it passes;
- one fixture per project kind;
- running `links doctor --json` in `react-native-detour/examples/expo-router` produces the payload, with
  checks only for what is actually wrong there.

## M3. Short links and stats (needs B1)

The dashboard client lives in `src/cli/domain/links/api.ts`. It uses `dashboardFetch`, `dashboardHeaders`
and `readJson` from `src/cli/domain/dashboard.ts`, and calls `${dashboardBaseUrl()}/api/manage/…` and
`/api/analytics/stats`.

| CLI | MCP | Route | Notes |
| --- | --- | --- | --- |
| `links list [--search <s>]` | `list_short_links { search? }` | `GET /api/manage/short-links` | No pagination on the server, which caps results at 1000 rows. Search `name`, `parameters` and `url` on the client. |
| `links create <parameters> [--name] [--metadata <json\|@file>] [--yes]` | `create_short_link { parameters, name?, metadata? }` | `POST` | Prints `url`. 402 means the free-plan limit of 50 links. |
| `links update <id\|hash> [--parameters] [--name] [--metadata …\|--clear-metadata] [--yes]` | `update_short_link { id, … }` | `PATCH` | A hash is resolved to an id through `list`. Absent means unchanged; `null` clears. |
| `links delete <id\|hash> --yes` | `delete_short_link { id }` | `DELETE` (B2) | Only after B2. |
| `links base` | `get_link_settings` | `GET /api/manage/links` | `url`, `redirect_url`, `app_hash`. |
| `links stats [--type overview\|links\|events] [--since] [--until] [--platform] [--short-link <hash\|url>] [--format json\|csv] [--all]` | `get_link_stats { … }` | `GET /api/analytics/stats` | See below. |

Details for `links stats`:
- The default range is the last 30 days. Reject a range over 120 days before calling.
- Send `envelope=true`.
- `--all` follows `meta.next_offset`.
- `--short-link` filters rows by their `short_link` URL on the client, because that column is the only
  way to tell short links apart.
- The MCP tool always returns JSON.

Shared behaviour:
- A 429 is retried once if `Retry-After` is 10 seconds or less.
- A 401 says to run `login`.
- A 403 names the role that is needed.
- `metadata` is validated with the shape from `detour-website`'s `lib/schemas/linkMetadata.ts:43-67` and
  sent as given. The server's `issues[]` are shown next to their paths.

**Done:**
- tests with a mocked `fetch` show each command's `--json` equals its tool's output;
- 401, 402, 403 and 429 each map to a message with a `fix`;
- create, then update, then list against a dashboard running locally with a CLI Key.

## M4. `links doctor <url> --device`

Opens the link on a connected Android device or a booted iOS simulator, reports whether the app or the
browser handled it, and, when it was the browser, says why.

- **CLI:** `links doctor <url> --device [--platform ios|android] [--device-id <id>]`.
- **MCP:** `test_link_on_device { url, platform?, deviceId? }`. This is a separate tool because it has a
  side effect: every run is a real click in the stats. The description says so.
- **Payload:** `{ landedIn: "app" | "browser" | "chooser" | "unknown", handler?, checks: DoctorCheck[] }`.

Pick the device with `AndroidAdbDriver.device()` and `IosSimctlDriver.device()` from `src/mcp/device.ts`.
The probes themselves are new code in `src/cli/domain/links/device-probe.ts`.

**Android**
1. Run `am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d <url>`. Never
   pass the package: with it, Android skips domain verification and the test passes on a broken setup.
2. Read the `Activity:` line from `-W` to see what handled the link.
3. On Android 17+ (`getprop ro.build.version.sdk` ≥ 37), use `--debug-link` first. Fall back to the
   plain call when the option is unknown.
4. When the link did not reach the app:
   - report the host's lines from `pm get-app-links <pkg>`. Do not hard-code the list of states: the
     research refuted it;
   - get the installed APK's fingerprint with `pm path`, `adb pull` and M1's `apksigner` reader, and
     compare it with `assetlinks.json`;
   - suggest `pm verify-app-links --re-verify <pkg>` as the `fix`.

**iOS simulator** (tested on runtime 26.5)
1. Run `xcrun simctl openurl <udid> <url>`.
2. Read the next `lsd` line in the simulator log:
   - `Sending request to open "<bundleId>" with action(s): UIActivityContinuationAction` means the app;
   - `Sending request to open "com.apple.mobilesafari"` means the browser;
   - ignore the `CoreSimulatorBridge … Opening URL` line: it appears every time.
3. Explain a miss from the simulator's `com.apple.SharedWebCredentials/swc.db` entry for the host. It is
   an `NSKeyedArchiver` plist, readable without sudo. Compare its `appID` with the AASA `appID`; also
   report its `mode`, `lastChecked` and `error`.
4. `swcd` writes the entry about 40 seconds after install. Until then, report `swc-entry-pending`.
5. Logs and `swc.db` are private formats. Whatever the parser does not recognize gives `landedIn:
   "unknown"` with the check `device-result-unknown`, never a thrown error.

Out of scope here: physical iPhones (`devicectl` sysdiagnose) and automated deferred-link tests.

**Done:**
- the parsers pass on real output saved under `__tests__/fixtures/device/`. iOS needs the four scenarios
  from the proposal: correct Team ID, wrong Team ID, path outside the AASA, app not installed. Android
  needs app, browser and chooser;
- a manual run of those four iOS scenarios gives the expected `landedIn` and reason.

## M5. MCP prompt `setup-deep-links`

- Add `src/cli/mcp/prompts/setup-deep-links.ts`, register it in `MCP_PROMPTS`, and add the goal to the
  `get_workflow_guide` enum.
- The prompt points the agent to the `detour-onboarding` skill from `software-mansion-labs/skills`
  instead of copying it, so it stays in step with the docs. It installs with
  `npx skills add software-mansion-labs/skills`. The prompt asks the developer to install the skill
  when it is missing. Its own steps:
  1. Find the platform with `run_links_doctor`, using its `project.kind`.
  2. Get the dashboard values: bundle ID, Team ID, package name, and fingerprints from
     `get_signing_fingerprints`.
  3. Paste the config the dashboard generates in App configuration. Never write the intent filter by
     hand.
  4. Run `run_links_doctor` until it reports zero errors.
  5. Run `test_link_on_device`.
- Expo with EAS: point to `eas integrations:detour:connect` (expo/eas-cli#4461) once it is released.
- `boundary()` in `src/cli/mcp/prompts/shared.ts` says the server is bound to one experiments config.
  Reword it so the links tools are clearly unbound.

**Done:** `prompts/list` includes `setup-deep-links`, and `get_workflow_guide { goal: "setup-deep-links" }`
returns its text.

## M6. Docs and metadata

- A `links` section in `README.md`.
- A `links` paragraph in `mcpInstructions`.
- `USAGE_REQUIREMENTS` entries: a JDK for `links fingerprint`; a booted simulator or connected device
  for `--device`.
- The `package.json` description mentions links.
- The `detour` bin (D1).

**Done:** `--help` for every `links` command shows its requirements. Every new tool name appears in
`mcpInstructions`.

## Out of scope

On the dashboard, these actions are session-only: there is no API-key route for them.
- webhooks;
- custom domains;
- smart banners;
- imports;
- members and invites;
- creating, renaming and deleting Apps;
- generating API keys;
- link redirect settings.

Revisit them after `links` ships. Each would need its own backend route, as B1 does.

## Check catalogue

Every check `links doctor` can report. "Needs" says what the check depends on.

| id | level | Fires when | Needs |
| --- | --- | --- | --- |
| `ios-no-associated-domains` | error | no `applinks:` entry | |
| `ios-domain-port` | error | an `applinks:` entry has a port | |
| `ios-developer-mode` | warn | an entry ends in `?mode=developer` (remove before TestFlight) | |
| `ios-team-id-unknown` | warn | no Team ID in the project, so Xcode picks the Mac's default team | |
| `expo-config-dynamic` | warn | `app.config.*` could not be evaluated, so `app.json` was used | |
| `aasa-redirect` | error | the AASA answers 3xx | network |
| `aasa-not-configured` | error | 404 `No entry found`: the host has no App in Detour | network |
| `aasa-unreachable` | error | another non-200 status, or invalid JSON | network |
| `aasa-app-missing` | error | `TEAMID.bundleId` is not in `details`; `null` in `appID` means the dashboard lacks a Team ID or bundle ID | network |
| `aasa-path-unmatched` | error | the given `url` path matches no pattern | network, `url` |
| `aasa-mixed-format` | warn | `appID`/`paths` and `appIDs`/`components` are mixed | network |
| `aasa-cdn-stale` | warn | Apple's CDN copy is missing or differs (refreshes within about 24 h) | network |
| `android-no-intent-filter` | error | no VIEW + BROWSABLE + DEFAULT https filter for the host | |
| `android-no-autoverify` | error | no such filter has `autoVerify="true"` | |
| `android-extra-host` | warn | the manifest has a host Detour does not serve: on Android ≤ 11 it breaks verification of every host | network |
| `assetlinks-redirect` / `assetlinks-not-configured` / `assetlinks-unreachable` | error | as for the AASA | network |
| `assetlinks-package-missing` | error | no entry with this `package_name` | network |
| `assetlinks-fingerprint-missing` | warn | a local fingerprint from M1 is not listed | network, M1 |
| `dal-not-linked` | warn | Google's `assetlinks:check` does not return `linked` (cached for 10–60 min) | network |
| `jdk-missing` | warn | no `keytool`, so fingerprints were not checked | |
| `sdk-missing` | warn | no Detour SDK in the dependencies | |
| `sdk-credentials-missing` | warn | no `EXPO_PUBLIC_DETOUR_APP_ID` or `EXPO_PUBLIC_DETOUR_API_KEY` in `.env*` (React Native) | |
| `host-mismatch` | error | the local hosts do not include the App's `linkHost` | login, B3 |
| `custom-domain-pending` | info | the App's custom domain waits for DNS; the doctor skips its files until it serves | login, `customDomain` in `whoami` |
| `custom-domain-missing` | warn | the custom domain waits for DNS, and the app is not set up for it yet | login, `customDomain` in `whoami` |
| `custom-domain-old-host` | info | the App moved to its custom domain; the doctor skips the org host still in the config | login, `customDomain` in `whoami` |
| `custom-domain-inactive` | warn | the custom domain is assigned but does not serve (DNS or plan) | login, `customDomain` in `whoami` |
| `host-placeholder` | error | a host is still `<your-org>.godetour.link` or similar from the docs | |
| `url-host-unknown` | error | the given `url` is on a host the app is not set up for | `url` |
| `ios-bundle-id-unknown` | warn | no bundle ID was found, so the AASA was not checked for the app | |
| `project-debug-keystore-missing` | info | an Expo or React Native app has no `android/app/debug.keystore` yet | |
| `device-app-not-installed` | error | the app is not on the simulator or device | `--device` |
| `device-team-id-mismatch` | error | the simulator's `swc.db` has the app under a Team ID the AASA does not list | `--device` |
| `device-aasa-error` | error | the simulator's last AASA fetch failed (`lastErrorJSON`) | `--device` |
| `device-host-not-declared` | error | `pm get-app-links` lists no state for the host | `--device` |
| `device-domain-unverified` | error | the host's state is not `verified`, `approved` or `system_configured` | `--device` |
| `device-assetlinks-unavailable` | error | the host serves no `assetlinks.json` | `--device` |
| `device-fingerprint-mismatch` | error | the installed app's key is not in `assetlinks.json` | `--device` |
| `device-link-resolution` | info | Android 17+ `--debug-link` explains the resolution | `--device` |
| `swc-entry-pending` | info | the simulator has not verified the host yet | `--device` |
| `device-result-unknown` | info | the device output was not recognized | `--device` |
