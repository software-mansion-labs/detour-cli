import { createHash } from "node:crypto";

type Shares<T extends string> = readonly (readonly [value: T, percent: number])[];

/**
 * What mock devices say about themselves, with each value's share of devices in percent. The same
 * table is in detour-website `scripts/seedDevices.ts`; each repo's test pins the same three devices.
 */
export const MOCK_ATTRIBUTE_SPREAD = {
  platform: [
    ["ios", 60],
    ["android", 40],
  ],
  appVersion: [
    ["2.2.0", 20],
    ["2.3.0", 50],
    ["2.4.0", 30],
  ],
  /** By platform, in equal shares. */
  osVersion: {
    ios: ["17.5", "18.1"],
    android: ["13", "14"],
  },
  locale: [
    ["en-US", 50],
    ["pl-PL", 20],
    ["de-DE", 15],
    ["es-ES", 15],
  ],
  channel: [
    ["production", 85],
    ["preview", 15],
  ],
  bundle: [
    ["update", 70],
    ["embedded", 30],
  ],
} as const satisfies {
  platform: Shares<"ios" | "android">;
  appVersion: Shares<string>;
  osVersion: Record<"ios" | "android", readonly string[]>;
  locale: Shares<string>;
  channel: Shares<string>;
  bundle: Shares<"update" | "embedded">;
};

/** A mock device's attributes, as an Exposure carries them. */
export type MockDeviceAttributes = {
  platform: "ios" | "android";
  appVersion: string;
  osVersion: string;
  locale: string;
  channel: string;
  isEmbedded: boolean;
};

/** 0 ≤ n < 1, the same for the same label on every run. */
function unitHash(label: string): number {
  return createHash("sha256").update(label).digest().readUInt32BE(0) / 2 ** 32;
}

function pick<T extends string>(shares: Shares<T>, at: number): T {
  let cumulative = 0;
  for (const [value, percent] of shares) {
    cumulative += percent;
    if (at * 100 < cumulative) return value;
  }
  return shares[shares.length - 1]![0];
}

/**
 * The attributes of the mock device with this index. Each is drawn on its own from a hash of the
 * index, so they are the same on every run and independent of each other and of the variant.
 */
export function mockDeviceAttributes(index: number): MockDeviceAttributes {
  const draw = (attribute: string) => unitHash(`${attribute}:${index}`);
  const platform = pick(MOCK_ATTRIBUTE_SPREAD.platform, draw("platform"));
  const osVersions = MOCK_ATTRIBUTE_SPREAD.osVersion[platform];
  return {
    platform,
    appVersion: pick(MOCK_ATTRIBUTE_SPREAD.appVersion, draw("appVersion")),
    osVersion: osVersions[Math.floor(draw("osVersion") * osVersions.length)]!,
    locale: pick(MOCK_ATTRIBUTE_SPREAD.locale, draw("locale")),
    channel: pick(MOCK_ATTRIBUTE_SPREAD.channel, draw("channel")),
    isEmbedded: pick(MOCK_ATTRIBUTE_SPREAD.bundle, draw("bundle")) === "embedded",
  };
}
