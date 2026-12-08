# `@swmansion/detour-cli`

The `detour` CLI and an MCP server for coding agents. For Detour Experiments, experiments with two to six variants (A/B/n) and feature flags for Expo and React Native declared in TypeScript with the `@swmansion/react-native-detour-experiments` SDK.

**Documentation: [detour.swmansion.com/docs/experiments](https://detour.swmansion.com/docs/experiments/)**

## Install

```bash
npx @swmansion/detour-cli init
```

The CLI needs Node.js 20.19 or later (22.12 or later on Node 22).

`init` installs the SDK, writes `detour-experiments.config.json` and an empty registry, stores a CLI key for your Detour app, and adds the MCP server to your editors.

Then wrap the root layout in the provider:

```tsx
// app/_layout.tsx
import { DetourExperimentsProvider } from "@swmansion/react-native-detour-experiments";
import { Stack } from "expo-router";
import registry from "../src/experiments";

const detourConfig = {
  apiKey: process.env.EXPO_PUBLIC_DETOUR_API_KEY,
  appID: process.env.EXPO_PUBLIC_DETOUR_APP_ID,
};

export default function RootLayout() {
  return (
    <DetourExperimentsProvider registry={registry} detourConfig={detourConfig}>
      <Stack />
    </DetourExperimentsProvider>
  );
}
```

Install `@react-native-async-storage/async-storage` if the app does not have it. Without a persistent storage, a device gets a new device ID, and can get another variant, on every cold start. See [Setup](https://detour.swmansion.com/docs/experiments/getting-started/setup/).

## Usage

Run the CLI through your package manager, for example `npx detour doctor`.

```bash
detour new experiment PromoBanner --component src/components/Header.tsx --metric cta_click
detour doctor PromoBanner                   # also the check to run in CI
detour update PromoBanner --target-mde 0.05 # set the test plan before the rollout
detour update PromoBanner --rollout 50      # after a build with the experiment ships
detour stats PromoBanner
detour conclude PromoBanner --winner B
```

```tsx
const { variant, logOutcome } = useExperiment(PromoBanner);
const { enabled } = useFeatureFlag(DarkMode);
```

`init` and `login` need a terminal. Before the first experiment or flag, an owner or admin of your Organization accepts the Experiments terms in the dashboard's Experiments tab. A coding agent runs the other steps through the MCP server. See [MCP Quickstart](https://detour.swmansion.com/docs/experiments/getting-started/mcp-quickstart/).

## Guides

- [Add a Feature Flag](https://detour.swmansion.com/docs/experiments/getting-started/add-a-flag/)
- [Add an Experiment](https://detour.swmansion.com/docs/experiments/getting-started/add-an-experiment/)
- [Plan the Test](https://detour.swmansion.com/docs/experiments/getting-started/plan-the-test/)
- [Ship and Roll Out](https://detour.swmansion.com/docs/experiments/getting-started/ship-and-roll-out/)
- [Read and Conclude](https://detour.swmansion.com/docs/experiments/getting-started/read-and-conclude/)
- [CLI Reference](https://detour.swmansion.com/docs/experiments/sdk-cli/cli/)

## Releasing

A release starts with a version bump merged into `main`. Nothing is published or tagged from your machine.

1. Open a pull request with the bump:

   ```sh
   git switch -c release/0.6.2 origin/main
   npm pkg set version=0.6.2
   git commit -am "chore: release 0.6.2"
   gh pr create --fill
   ```

2. Merge it. The [Release](.github/workflows/release.yml) workflow lints, tests and stages the version on npm through trusted publishing, then creates the `v0.6.2` tag and the GitHub release.
3. A package maintainer approves the staged version with 2FA: open the package on npmjs.com and go to Staged Packages, or run `npm stage approve <stage-id>` (`npm stage list @swmansion/detour-cli` shows the id). The version is installable only after this step.

Only stable `X.Y.Z` versions are supported. Don't put `[skip ci]` in the merge commit title, as it stops the workflow from starting. To drop a staged version, reject it on npm, delete the tag and the GitHub release, and release the next patch.
