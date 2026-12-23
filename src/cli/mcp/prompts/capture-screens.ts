import { z } from "zod";
import { EXPERIMENTS_DIR } from "../../../config";
import { boundary, cliInvocation, DEV_DATA_CONFIRMED, text } from "./shared";

export const captureScreensPrompt = {
  description:
    "Screenshot an experiment's or flag's screens from a booted simulator and publish the visual screen graph to the dashboard",
  argsSchema: {
    id: z
      .string()
      .optional()
      .describe("Experiment or flag key to capture (e.g. PromoBanner)"),
    platform: z
      .enum(["ios", "android"])
      .optional()
      .describe("Device platform to capture on (default: ios)"),
  },
  build(args: { id?: string; platform?: "ios" | "android" }, cli: string) {
    const key = args.id ?? "<experimentKey>";
    const platformArg = args.platform ? ` --platform ${args.platform}` : "";

    return text(`${boundary(cli)}

## Goal: capture-screens
Photograph every variant of an experiment or a feature flag on a real simulator, then publish a screen graph the Organization can review side by side on the dashboard.

A flag is captured like an experiment: one pass per variant letter it declares, and its shots are filed under those letters. \`A\` is the flag off; a flag declared without \`variants\` has \`A\` and \`B\`.

### CLI invocation
${cliInvocation(cli)}

### Who runs the capture
**This MCP server cannot drive a simulator.** \`plan_screen_capture\` and \`capture_screens\` are read-only: they inspect the repo, check the Experiments terms, and return the exact CLI command. The screenshots are taken by \`${cli} capture\`, against a booted device.

- **You may run it yourself**, as \`${cli} capture ${key} --yes\`, when all four hold: your shell runs on the machine with the booted simulator or emulator, the Experiments terms are accepted (\`get_capture_status\`), ${DEV_DATA_CONFIRMED}, and every planned screen with a dynamic route has its values in \`routeParams\`. The returned command carries them as \`--param\` flags; a value it lacks is asked for only at the CLI's prompts, which \`--yes\` skips. With \`--yes\` it needs no interactive terminal; it skips a blocked screen instead of asking, exits non-zero and does not publish.
- **Otherwise hand over the command** for the developer to run in their terminal, where they can retry or navigate by hand when a screen is blocked. There the CLI first asks them to confirm the device holds development data only.

Either way, get the plan right first so the run works on the first try. Never report screens as captured or published unless a tool or command result said so.

### The whole App
\`${cli} capture --app\` photographs every route once instead of one key's screens, for the application map on the dashboard home. Pass \`app: true\` in place of the key to \`plan_screen_capture\`, \`capture_screens\`, \`publish_screen_map\` and \`get_experiment_screens\`. It differs from a key's capture in three ways:
- Each screen gets one screenshot, with every experiment forced to \`A\` and every flag to its declared default. Variants come from each key's own capture, which the dashboard lays over this map.
- It publishes what it reached. A screen it could not reach (a dynamic route with no value, a sign-in wall, a route that only redirects) is on the map without a screenshot and is listed under "Left out"; the run still exits zero unless no screen was captured. So you may run it with \`--yes\` when the plan has dynamic routes, and those screens are left out.
- It needs no experiment or flag in the registry, and takes neither a key nor \`--no-neighbours\`.

### Requirements, all of which the plan will check for you
- **Expo Router only.** Screens are enumerated from route files and reached by deep link. A React Navigation / \`AppRegistry\` app has no routes to enumerate and cannot be captured.
- A **booted** simulator or emulator running a **development build** of the app, with Metro. A release build ignores the deep link that forces a variant; the CLI checks for a development build before it shoots.
- Recommended: **Argent** (\`npx @swmansion/argent@latest init -y\`). With it the CLI taps the iOS "Open in <app>?" deep-link alert, detects sign-in screens and places event boxes; without it the CLI uses xcrun simctl or adb, says so before the plan, and the developer taps that alert by hand. In Claude Desktop, the Code tab's iOS Simulator pane shows the device.
- A URL \`scheme\` in \`app.json\` — the deep links are built from it.
- The **Experiments terms** accepted for the App's Organization, by an owner or admin in the dashboard's Experiments tab (they gate taking screenshots, --publish=false included, not only uploading them). Only a person can accept them, so **you cannot** — point the developer to the dashboard. The plan does not need them and reports them missing as a \`warn\`-level \`terms-not-accepted\` blocker; the capture itself will not run without them.
- The experiment or flag declared in the registry, with its hook reached from a route (a component experiment's variants, or a \`useFeatureFlag(<Declaration>)\` call).

### Workflow:
1. **Check the Experiments terms**:
   - Call MCP tool \`get_capture_status\`.
   - If \`accepted\` is false, send the developer to \`acceptUrl\`, where an owner or admin of the Organization accepts the terms. You can plan (step 2) meanwhile, but the capture will not run until they are accepted.

2. **Plan before capturing**:
   - Call MCP tool \`plan_screen_capture\` with \`experimentKey: "${key}"\`${args.platform ? ` and \`platform: "${args.platform}"\`` : ""}.
   - Read \`blockers\` first. Every entry has a \`fix\`; resolve the \`error\`-level ones before going further. Common ones: \`no-expo-router\`, \`scheme-missing\`, \`registry-empty\`, \`no-focus-screen\`.
   - \`warn\`-level \`anchor-*\` entries mean a \`logOutcome\` anchor and its \`triggerAnchorProps\` tag don't pair up, so that trigger may get no box or the wrong one. They never stop a capture; pass each \`fix\` on to the developer.
   - Then read \`screens\`. Each lists the experiments and flags on it with the \`variants\` capture will photograph, and carries the \`route\`, whether it is the screen under test (\`role: "focus"\`) or a neighbour one hop away, and the \`deepLink\` capture will actually open. A \`deepLink\` of \`null\` means a dynamic segment has no value yet.
   - \`plan.unresolvedParams\` lists those segments. Ask the developer for real values (a playlist id, an order id) — you cannot invent them, and a wrong one lands on an error screen that gets photographed as if it were the feature. Pass them as \`routeParams\`, so the returned command carries them as \`--param\` flags; or hand the run over, where the CLI asks for them at its prompts; or skip those screens with \`neighbours: false\` when they are only neighbours.
   - **Decide on the neighbours.** \`neighbours\` lists the screens one hop away, which capture also photographs so the board shows how users reach the screen under test, each with \`mayBlock\`. Skip them (\`neighbours: false\` on \`capture_screens\`, \`--no-neighbours\` on the CLI) when they would need sign-in, need route values you don't know, or are unrelated to the test, such as a settings screen reached from a shared header. Tell the developer your choice and why in one sentence.

3. **Show the plan, then run or hand over the command**:
   - Summarize in plain text: which screens, in what order, reached how.
   - Run the \`cliCommand\` from \`capture_screens\` yourself with \`--yes\` when the conditions above hold, or give it to the developer (it carries \`--no-neighbours\` when you passed \`neighbours: false\`), or:
\`\`\`bash
${cli} capture ${key}${platformArg}
\`\`\`
   - The developer can preview the same plan themselves without a device:
\`\`\`bash
${cli} capture ${key}${platformArg} --plan
\`\`\`

4. **While it runs (developer-side, for your context)**:
   - Capture pins each variant with a \`detour_experiments_force\` deep-link parameter naming its letter, for a flag too, so every variant is photographed regardless of bucketing.
   - Before the plan the CLI names its driver and, without Argent, what is lost. On iOS each deep link can raise an "Open in <app>?" alert; without Argent it stays up until someone taps Open, and the CLI reports the screen as stuck.
   - If a tool in your tool list can see and tap the simulator or emulator, you may watch the device while the capture runs and tap **Open** on that alert yourself. Touch nothing else: the screenshots are of whatever is on screen.
   - When a screen cannot be reached — a sign-in wall, a dead deep link, a missing id — the CLI stops and offers **retry**, **capture what is on screen** (they navigate there by hand), or **skip**. This is interactive by design; \`--yes\` and \`--json\` skip blocked screens instead of asking, and exit non-zero.
   - A screen that looks identical for two variants is a warning, not a blocker. The likely cause is a release build; it is fine when the variants differ in logic, not visuals.
   - Results land in \`${EXPERIMENTS_DIR}/screens/\` beside detour-experiments.config.json, as PNGs plus \`<key>.map.json\`.
   - The CLI does **not** publish a partial capture: a half-empty board looks like the experiment genuinely has missing screens. It still stages it, and \`publish_screen_map\` publishes whatever is staged, partial or not, so call it only when the developer asks to publish what was captured.
   - At the end the CLI lists **triggers with no box**, grouped by screen (also \`unlocated\` in \`--json\` output). Those triggers are drawn without a box on the dashboard. Missing boxes are never blockers.

5. **Tag the unlocated triggers and capture again**:
   - Read the list from the capture output (\`unlocated\` with \`--json\`), or from \`${EXPERIMENTS_DIR}/screens/<key>.capture.json\`, which the CLI writes beside the map. \`publish_screen_map\` returns it too, as \`unlocatedTriggers\` (plus any \`captureWarnings\`, such as a driver that can't read the element tree). Each entry names the file and line of its \`logOutcome\`.
   - For each one, follow its \`hint\`: add the tag to the element that fires it, the one whose \`on*\` handler reaches that \`logOutcome\`, as \`{...triggerAnchorProps("<metric>")}\` imported from \`@swmansion/react-native-detour-experiments\`, with the key as the second argument when the trigger has an \`anchor\`. If that element already has a \`testID\`, leave it alone.
   - Edit the developer's code only to add these tags, and say which elements you tagged. Then capture again, the same way as before (yourself with \`--yes\`, or by asking the developer); it picks the tags up.
   - A trigger fired from no element (a timer, a network callback) has nothing to box; leave it listed.

6. **Confirm the result**:
   - Call MCP tool \`get_experiment_screens\` with the key to read back what the dashboard stored.
   - Point the developer at the experiment page with \`?screens=board\` (add \`&variant=B\` for another variant) to see the graph and the side-by-side variant comparison.
   - If they later change a variant's UI, the screenshots are stale — re-run the same capture command.`);
  },
} as const;
