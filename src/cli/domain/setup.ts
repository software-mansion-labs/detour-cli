import { PACKAGE_NAME } from "../../constants";
import { APP_ID_ENV, PUBLISHABLE_KEY_ENV } from "../../config";

/**
 * The edit to an existing file an app makes by hand, once. The docs describe it, `doctor` verifies it,
 * and the MCP `setup-experiments` prompt walks an agent through it.
 */
export type SetupItem = {
  id: "app-root";
  consumer: string;
  /** What to add, ready to paste. */
  snippet: string;
  why: string;
};

/** What every app needs: every kind of experiment and flag works once it is in place. */
export const BASE_SETUP: readonly SetupItem[] = [
  {
    id: "app-root",
    consumer: "App root",
    snippet: [
      `import { DetourExperimentsProvider } from "${PACKAGE_NAME}";`,
      `import registry from "./experiments";`,
      ``,
      `// The object DetourProvider takes as \`config\`. Expo inlines these two only in the app's own`,
      `// code; a bare React Native app puts its App ID and Publishable Key here.`,
      `const detourConfig = { apiKey: process.env.${PUBLISHABLE_KEY_ENV}, appID: process.env.${APP_ID_ENV} };`,
      ``,
      `export function Root({ children }: { children: React.ReactNode }) {`,
      `  return (`,
      `    <DetourExperimentsProvider registry={registry} detourConfig={detourConfig}>`,
      `      {children}`,
      `    </DetourExperimentsProvider>`,
      `  );`,
      `}`,
    ].join("\n"),
    why:
      "Wrap the app once. `registry` lets hooks and overrides see every declaration. " +
      "`detourConfig` carries the App and its Publishable Key: the SDK cannot read the env variables itself, because Expo does not inline them inside a package. " +
      "It is the object `DetourProvider` takes as `config`, so an app that also uses Detour passes both providers the same one. " +
      "Users are bucketed by the device id shared with Detour, kept across restarts in AsyncStorage, the storage Detour uses; a custom `config.storage` reaches both SDKs through that same object. " +
      "Every variant and flag is decided once per launch. At startup the SDK loads what it decides from: the device id and the remote config. The provider renders at once; only a component that reads an experiment or a flag while the SDK is still loading waits, by suspending for a few tens of milliseconds (on a first launch, up to `firstLaunchTimeoutMs` for the first config). " +
      "An app with an experiment or a flag on a screen it can open on keeps its own splash screen up during that wait: `useExperimentsReady()`, called in a component under the provider, is `false` while the SDK is loading and `true` once it has loaded, and the app hides its splash screen when it turns `true` (with `expo-splash-screen`: `SplashScreen.preventAutoHideAsync()` at module scope of the root, then `SplashScreen.hide()` in an effect).",
  },
];

export function setupSnippet(id: SetupItem["id"]): string {
  return BASE_SETUP.find((item) => item.id === id)!.snippet;
}
