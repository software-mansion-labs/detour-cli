<img width="1660" height="508" alt="image" src="https://github.com/user-attachments/assets/92cb9d25-7985-446c-b9c8-eb167b658b2b" />

# `@swmansion/detour-cli`

The `detour` CLI and an MCP server for coding agents. For Detour Experiments, experiments with two to six variants (A/B/n) and feature flags for Expo and React Native declared in TypeScript with the `@swmansion/react-native-detour-experiments` SDK.

## Quick links
- Documentation: https://detour.swmansion.com/docs/experiments/sdk-cli/cli/
- NPM: https://www.npmjs.com/package/@swmansion/detour-cli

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

Commands are written as `detour <command>`. Run them as `npx @swmansion/detour-cli <command>`, for example `npx @swmansion/detour-cli doctor`. Without `@swmansion/detour-cli` in the app, `npx detour` downloads another npm package.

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
