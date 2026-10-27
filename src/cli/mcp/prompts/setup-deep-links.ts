import { z } from "zod";
import { boundary, text } from "./shared";

/**
 * Sets up Detour links in an app. The platform steps live in the `detour-onboarding` skill of
 * software-mansion-labs/skills, so this prompt points there instead of keeping a second copy.
 */
export const setupDeepLinksPrompt = {
  description:
    "Set up Detour Universal Links and App Links in an app (React Native, Expo, native iOS or Android, Flutter), then verify with run_links_doctor and test_link_on_device",
  argsSchema: {
    platform: z.string().optional().describe("expo, react-native, ios, android or flutter; read from the project when omitted"),
  },
  build(args: { platform?: string }, cli: string) {
    return text(`${boundary(cli)}

## Goal: setup-deep-links
Make links on the App's Detour host open this app, on iOS and Android, and hand the SDK the link.${args.platform ? ` The developer named the platform: ${args.platform}.` : ""}

### Source of the setup steps
Follow the \`detour-onboarding\` skill from software-mansion-labs/skills (\`migrate-to-detour\` when the app uses Branch or AppsFlyer today) for every platform-specific step, including SDK installation. If neither skill is available to you, ask the developer to install them (\`npx skills add software-mansion-labs/skills\`, or in Claude Code \`/plugin marketplace add software-mansion-labs/skills\`), and meanwhile follow the Detour docs' SDK installation page for the platform.

### Steps
1. Call \`run_links_doctor\` with offline: true. \`project.kind\` names the platform, and \`project.ios\` / \`project.android\` show the bundle ID, Team ID, package name and hosts the CLI read. Ask for what is missing in plain chat text.
2. Dashboard values. The developer enters these in Dashboard › App configuration; you cannot:
   - iOS: Bundle ID and Team ID, as \`run_links_doctor\` read them.
   - Android: Package Name, and the SHA-256 fingerprints from \`get_signing_fingerprints\` (each says whether it goes under Debug Certificates or Production certificate, and which builds it signs). The developer can send them with \`${cli} links fingerprint --push\`. Keys that live in EAS or Play App Signing are listed under \`remote\` with where to copy them from.
   - Expo with EAS: \`eas integrations:detour:connect\` fills these in from EAS credentials, where the installed eas-cli has it.
3. App config. Paste exactly what Dashboard › App configuration generates: the \`applinks:\` associated domain and the Android intent filter with \`autoVerify\`. Never write the intent filter by hand and never add hosts the dashboard did not generate: on Android 11 and lower one unserved host breaks every host.
4. Install the SDK and read the link, per the skill. Credentials come from Dashboard › API configuration into env vars (\`EXPO_PUBLIC_DETOUR_APP_ID\`, \`EXPO_PUBLIC_DETOUR_API_KEY\` in React Native), never into code.
5. Call \`run_links_doctor\` (online) and fix every \`error\`, then call it again until there are none. A \`warn\` about Apple's CDN or Google's cache only means waiting.
6. With a development build installed on a booted simulator or a connected device, call \`test_link_on_device\` with a link on the App's host (\`get_link_settings\` gives the base link). \`landedIn: "app"\` is done; otherwise its checks say why. Each run counts as a click in the stats, so run it only when the setup changed.`);
  },
} as const;
