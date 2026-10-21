import { randomUUID } from "node:crypto";
import { bucketVariant, type RuleKind } from "../../runtime/assignment";
import { type AudienceCondition, matchesAudience } from "../../runtime/audience";
import type { AppEventInput, DashboardEventInput, ExposureInput } from "./dashboard";
import { mockDeviceAttributes, type MockDeviceAttributes } from "./mock-devices";

export type MockType =
  | "conversion"
  | "funnel"
  | "mean"
  | "ratio"
  | "retention";

/**
 * The dashboard replaces an event timestamp more than 7 days old with its
 * arrival time, so mock data can't reach further back.
 */
export const MAX_MOCK_DAYS = 7;

export const MOCK_TYPES: readonly MockType[] = [
  "conversion",
  "funnel",
  "mean",
  "ratio",
  "retention",
] as const;

export type MockOptions = {
  experimentKey: string;
  type: MockType;
  variants?: string[] | undefined;
  users?: number | undefined;
  days?: number | undefined;
  metric?: string | undefined;
  denom?: string | undefined;
  metrics?: string | undefined;
  /** A's share of two variants, 0 to 1. Given, it replaces the item's own split of the enrolled. */
  split?: number | undefined;
  /** Weights by variant. Given, they replace the item's own split of the enrolled. */
  weights?: Record<string, number> | string | undefined;
  /**
   * The item's traffic on the dashboard. Its rollout decides which devices are enrolled; without
   * `split` or `weights`, and with the same variants, its weights deal the enrolled out.
   */
  traffic?: MockTraffic | undefined;
  /** The item's audience on the dashboard: only devices in it produce events. */
  audience?: AudienceCondition[] | null | undefined;
  rateA?: number | undefined;
  rateB?: number | undefined;
  rates?: Record<string, number> | string | undefined;
  meanA?: number | undefined;
  meanB?: number | undefined;
  means?: Record<string, number> | string | undefined;
  stdA?: number | undefined;
  stdB?: number | undefined;
  stds?: Record<string, number> | string | undefined;
  events?: number | undefined;
  funnelSteps?: string[] | string | undefined;
  stepRatesA?: number[] | string | undefined;
  stepRatesB?: number[] | string | undefined;
  stepRates?: Record<string, number[] | string> | string | undefined;
  milestones?: number[] | string | undefined;
  ratesA?: Record<number, number> | number[] | string | undefined;
  ratesB?: Record<number, number> | number[] | string | undefined;
  now?: number | undefined;
  seed?: number | undefined;
  [key: string]: unknown;
};

/** How an item enrolls and splits its devices on the dashboard. */
export type MockTraffic = {
  /** Decides the split of an item without weights, as it does in the SDK. Absent is an experiment. */
  kind?: RuleKind | undefined;
  variants: string[];
  rolloutPercent: number;
  variantWeights?: Record<string, number> | null | undefined;
};

/** One mock device that produces events: who it is and the variant it sees. */
export type MockDevice = {
  userId: string;
  variant: string;
  attributes: MockDeviceAttributes;
};

export type MockGenerationResult = {
  experimentKey: string;
  type: MockType;
  metric: string;
  /** The devices generated, the ones outside the audience included. */
  users: number;
  /** How many of them are outside the item's audience, and so produced nothing. */
  outsideAudience: number;
  /** How many of those in the audience the item's rollout leaves out, and so produced nothing. */
  notEnrolled: number;
  days: number;
  exposures: Record<string, number>;
  outcomes: Record<string, number>;
  totalEvents: number;
  events: DashboardEventInput[];
  summary: {
    description: string;
    details: Record<string, unknown>;
  };
};

/** Pseudo-random generator with optional deterministic seed (LCG) */
function createRandom(seed = 123456789) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/** Random normal distribution via Box-Muller transform */
function randomNormal(
  random: () => number,
  mean: number,
  stdDev: number
): number {
  const u1 = Math.max(1e-6, random());
  const u2 = random();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  return mean + z * stdDev;
}

function parseNumberList(input?: number[] | string): number[] | undefined {
  if (!input) return undefined;
  if (Array.isArray(input)) return input;
  const parts = input
    .split(/[,;\s]+/)
    .map((s) => parseFloat(s.trim()))
    .filter((n) => !isNaN(n));
  return parts.length > 0 ? parts : undefined;
}

function parseStepList(input?: string[] | string): string[] | undefined {
  if (!input) return undefined;
  if (Array.isArray(input)) return input;
  const parts = input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function parseRateMap(
  input?: Record<number, number> | number[] | string
): Record<number, number> | undefined {
  if (!input) return undefined;
  if (typeof input === "object" && !Array.isArray(input)) return input;
  if (Array.isArray(input)) {
    const map: Record<number, number> = {};
    const defaultDays = [1, 3, 7, 14, 30];
    input.forEach((rate, i) => {
      const day = defaultDays[i] ?? i + 1;
      map[day] = rate;
    });
    return map;
  }
  const parts = input.split(/[,;\s]+/);
  const map: Record<number, number> = {};
  for (const part of parts) {
    if (part.includes(":")) {
      const [k, v] = part.split(":");
      const d = parseInt(k!.trim(), 10);
      const r = parseFloat(v!.trim());
      if (!isNaN(d) && !isNaN(r)) map[d] = r;
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

export function resolveMockVariants(options: MockOptions): string[] {
  if (options.variants && Array.isArray(options.variants) && options.variants.length > 0) {
    const cleaned = options.variants
      .map((v) => (typeof v === "string" ? v.trim().toUpperCase() : ""))
      .filter((v) => /^[A-Z]$/.test(v));
    if (cleaned.length > 0) {
      return [...new Set(cleaned)].sort();
    }
  }
  return ["A", "B"];
}

export function parseWeights(
  input?: Record<string, number> | string,
  variants: string[] = ["A", "B"]
): Record<string, number> | undefined {
  if (!input) return undefined;
  if (typeof input !== "string") {
    if (typeof input === "object" && !Array.isArray(input)) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(input)) {
        const letter = k.trim().toUpperCase();
        if (/^[A-Z]$/.test(letter) && typeof v === "number" && !isNaN(v) && v >= 0) {
          map[letter] = v;
        }
      }
      return Object.keys(map).length > 0 ? map : undefined;
    }
    return undefined;
  }
  const parts = input.split(/[,;\s]+/);
  const weights: Record<string, number> = {};
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim();
    if (!part) continue;
    if (part.includes(":") || part.includes("=")) {
      const sep = part.includes(":") ? ":" : "=";
      const [k, v] = part.split(sep);
      const letter = k!.trim().toUpperCase();
      const num = parseFloat(v!.trim());
      if (/^[A-Z]$/.test(letter) && !isNaN(num) && num >= 0) {
        weights[letter] = num;
      }
    } else {
      const num = parseFloat(part);
      if (!isNaN(num) && num >= 0 && i < variants.length) {
        weights[variants[i]!] = num;
      }
    }
  }
  return Object.keys(weights).length > 0 ? weights : undefined;
}

export function parseVariantRateMap(
  input?: Record<string, number> | string,
  variants: string[] = ["A", "B"]
): Record<string, number> | undefined {
  if (!input) return undefined;
  if (typeof input !== "string") {
    if (typeof input === "object" && !Array.isArray(input)) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(input)) {
        const letter = k.trim().toUpperCase();
        if (/^[A-Z]$/.test(letter) && typeof v === "number" && !isNaN(v)) {
          map[letter] = v;
        }
      }
      return Object.keys(map).length > 0 ? map : undefined;
    }
    return undefined;
  }
  const parts = input.split(/[,;\s]+/);
  const map: Record<string, number> = {};
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim();
    if (!part) continue;
    if (part.includes(":") || part.includes("=")) {
      const sep = part.includes(":") ? ":" : "=";
      const [k, v] = part.split(sep);
      const letter = k!.trim().toUpperCase();
      const num = parseFloat(v!.trim());
      if (/^[A-Z]$/.test(letter) && !isNaN(num)) {
        map[letter] = num;
      }
    } else {
      const num = parseFloat(part);
      if (!isNaN(num) && i < variants.length) {
        map[variants[i]!] = num;
      }
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

/** A string reads as `A:1.0,0.5,0.2;B:1.0,0.7,0.4`. */
export function parseVariantStepRateMap(
  input?: Record<string, number[] | string> | string,
  variants: string[] = ["A", "B"]
): Record<string, number[]> | undefined {
  if (!input) return undefined;
  if (typeof input !== "string") {
    if (typeof input === "object" && !Array.isArray(input)) {
      const map: Record<string, number[]> = {};
      for (const [k, v] of Object.entries(input)) {
        const letter = k.trim().toUpperCase();
        const list = parseNumberList(v as number[] | string | undefined);
        if (/^[A-Z]$/.test(letter) && list) {
          map[letter] = list;
        }
      }
      return Object.keys(map).length > 0 ? map : undefined;
    }
    return undefined;
  }
  const entries = input.split(/;/);
  const map: Record<string, number[]> = {};
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!.trim();
    if (!entry) continue;
    if (entry.includes(":") || entry.includes("=")) {
      const sep = entry.includes(":") ? ":" : "=";
      const [k, v] = entry.split(sep);
      const letter = k!.trim().toUpperCase();
      const list = parseNumberList(v);
      if (/^[A-Z]$/.test(letter) && list) {
        map[letter] = list;
      }
    } else {
      const list = parseNumberList(entry);
      if (list && i < variants.length) {
        map[variants[i]!] = list;
      }
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

/** `split` is A's share of exactly A and B; with other variants it says nothing. */
function splitApplies(variants: string[]): boolean {
  return variants.length === 2 && variants[0] === "A" && variants[1] === "B";
}

/**
 * Whether the caller's `split` or `weights` decide the variants, in place of
 * the item's own split: a split for A and B, or weights that name a variant.
 */
export function hasCustomSplit(
  options: Pick<MockOptions, "split" | "weights">,
  variants: string[]
): boolean {
  return (
    (options.split !== undefined && splitApplies(variants)) ||
    parseWeights(options.weights, variants) !== undefined
  );
}

export function assignMockVariant(
  userIndex: number,
  totalUsers: number,
  variants: string[],
  weights?: Record<string, number> | undefined,
  split?: number | undefined
): string {
  if (variants.length === 0) return "A";
  if (variants.length === 1) return variants[0]!;

  if (splitApplies(variants) && split !== undefined) {
    return (userIndex - 1) / totalUsers < split ? "A" : "B";
  }

  if (weights && Object.keys(weights).length > 0) {
    const totalWeight = variants.reduce((sum, v) => sum + Math.max(0, weights[v] ?? 0), 0);
    if (totalWeight > 0) {
      const userRatio = (userIndex - 0.5) / totalUsers;
      let cumulative = 0;
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i]!;
        cumulative += Math.max(0, weights[v] ?? 0) / totalWeight;
        if (userRatio < cumulative || i === variants.length - 1) {
          return v;
        }
      }
    }
  }

  const variantIndex = Math.min(
    Math.floor(((userIndex - 1) * variants.length) / totalUsers),
    variants.length - 1
  );
  return variants[variantIndex] ?? variants[0]!;
}

/** What a mock run needs to know of the item on the dashboard. */
export type MockItem = {
  key: string;
  kind?: "experiment" | "flag" | undefined;
  status: string;
  winner?: string | null | undefined;
  variants?: string[] | null | undefined;
  rolloutPercent?: number | undefined;
  variantWeights?: Record<string, number> | null | undefined;
};

/** The item's traffic at a 100% rollout: mock data counts at any rollout, so mock enrolls every device. */
function fullTrafficOf(item: MockItem): MockTraffic {
  return {
    kind: item.kind,
    variants: item.variants && item.variants.length > 0 ? item.variants : ["A", "B"],
    rolloutPercent: 100,
    variantWeights: item.variantWeights,
  };
}

/** Whether the item's weights send every enrolled device to A. */
export function putsAllWeightOnA(item: MockItem): boolean {
  return !splitsTraffic(fullTrafficOf(item));
}

/** What mock deals devices by: all enrolled, split by the item's weights, or equally when all are on A. */
export function trafficOf(item: MockItem): MockTraffic {
  const traffic = fullTrafficOf(item);
  if (!putsAllWeightOnA(item)) return traffic;
  return { ...traffic, variantWeights: Object.fromEntries(traffic.variants.map((variant) => [variant, 1])) };
}

/** Why mock refuses this item, or null. The dashboard counts mock data at any rollout and while paused. */
export function mockRefusal(item: MockItem): string | null {
  if (!item.winner && item.status !== "completed") return null;
  const name = `${item.kind === "flag" ? "Flag" : "Experiment"} "${item.key}"`;
  return `${name} is concluded, so the dashboard would not count mock data for it.`;
}

const OPERATOR_WORDS: Record<string, string> = {
  is: "is",
  is_not: "is not",
  at_least: "at least",
  below: "below",
};

/** "platform is ios · appVersion at least 2.3": an audience in the dashboard's own attribute names. */
export function describeAudience(audience: AudienceCondition[]): string {
  return audience
    .map(({ attribute, operator, values }) => `${attribute} ${OPERATOR_WORDS[operator] ?? operator} ${values.join(" or ")}`)
    .join(" · ");
}

const BUCKETS = 100;
/**
 * The step between one device's enrollment bucket and the next one's. It shares no factor with 100, so
 * 100 devices in a row take each bucket once, and a run that stops partway is still spread evenly.
 */
const BUCKET_STRIDE = 61;
/** The step of the arm bucket from one hundred devices to the next: 100 less a stride of 63. */
const BLOCK_STRIDE = 37;

/**
 * The two buckets of the device at `position`, the same whatever the rollout, as a real device's are.
 * Any run of devices keeps to the rollout, and those it enrolls to the split: 10,000 take each pair once.
 */
function dealtBuckets(position: number): { enrollment: number; arm: number } {
  const enrollment = (position * BUCKET_STRIDE) % BUCKETS;
  const block = Math.floor(position / BUCKETS);
  return { enrollment, arm: (enrollment * BUCKET_STRIDE + block * BLOCK_STRIDE) % BUCKETS };
}

/** The item's own traffic as the runtime reads a rule; null when there is none to follow. */
function trafficRule(traffic: MockTraffic | undefined) {
  if (!traffic || traffic.variants.length === 0) return null;
  const { kind = "experiment", variants, rolloutPercent, variantWeights } = traffic;
  return { kind, variants, rolloutPercent, ...(variantWeights ? { variantWeights } : {}) };
}

/**
 * Whether the traffic enrolls devices into a variant other than A. If it does not, the dashboard
 * counts no production Exposure recorded under it.
 */
export function splitsTraffic(traffic: MockTraffic): boolean {
  const rule = trafficRule(traffic);
  if (!rule || rule.rolloutPercent <= 0) return false;
  for (let bucket = 0; bucket < BUCKETS; bucket += 1) {
    if (bucketVariant(bucket, rule, rule.kind) !== "A") return true;
  }
  return false;
}

function sameVariants(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((variant) => b.includes(variant));
}

/** The mock devices that produce events, and how many of `users` the audience and the rollout left out. */
export type MockPopulation = {
  devices: MockDevice[];
  outsideAudience: number;
  notEnrolled: number;
};

/**
 * Deals `users` devices out: those in `audience` are enrolled by the rollout of `traffic`, and the enrolled
 * get a variant by `split` or `weights`, else by `traffic` when it has these variants, else evenly.
 */
export function mockPopulation(options: MockOptions, variants: string[]): MockPopulation {
  const users = options.users ?? 100;
  const weights = parseWeights(options.weights, variants);
  const rule = trafficRule(options.traffic);
  const dealt = rule && !hasCustomSplit(options, variants) && sameVariants(rule.variants, variants) ? rule : null;

  const enrolled: { index: number; attributes: MockDeviceAttributes; arm: number }[] = [];
  let inAudience = 0;
  for (let index = 1; index <= users; index += 1) {
    const attributes = mockDeviceAttributes(index);
    if (!matchesAudience(options.audience, attributes)) continue;
    const { enrollment, arm } = dealtBuckets(inAudience);
    inAudience += 1;
    if (!rule || enrollment < rule.rolloutPercent) enrolled.push({ index, attributes, arm });
  }

  return {
    devices: enrolled.map(({ index, attributes, arm }, position) => ({
      userId: `usr_${index.toString().padStart(4, "0")}`,
      attributes,
      variant: dealt
        ? bucketVariant(arm, dealt, dealt.kind)
        : assignMockVariant(position + 1, enrolled.length, variants, weights, options.split),
    })),
    outsideAudience: users - inAudience,
    notEnrolled: inAudience - enrolled.length,
  };
}

export function generateConversionEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const {
    experimentKey,
    users = 100,
    days = 14,
    metric = "conversion",
    now = Date.now(),
  } = options;

  const variants = resolveMockVariants(options);
  const { devices, outsideAudience, notEnrolled } = mockPopulation(options, variants);
  const parsedRates = parseVariantRateMap(options.rates, variants);

  const targetRates: Record<string, number> = {};
  for (let idx = 0; idx < variants.length; idx++) {
    const v = variants[idx]!;
    if (parsedRates?.[v] !== undefined) {
      targetRates[v] = parsedRates[v]!;
    } else if (typeof options[`rate${v}`] === "number") {
      targetRates[v] = options[`rate${v}`] as number;
    } else if (v === "A") {
      targetRates[v] = options.rateA !== undefined ? options.rateA : 0.15;
    } else if (v === "B") {
      targetRates[v] = options.rateB !== undefined ? options.rateB : 0.25;
    } else if (options.rateB !== undefined) {
      targetRates[v] = options.rateB;
    } else {
      targetRates[v] = Math.min(0.95, 0.20 + idx * 0.04);
    }
  }

  const events: DashboardEventInput[] = [];
  const startMs = now - days * 24 * 60 * 60 * 1000;
  const timeSpanMs = days * 24 * 60 * 60 * 1000 * 0.95;

  const exposures: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  for (const v of variants) {
    exposures[v] = 0;
    outcomes[v] = 0;
  }

  for (const { userId, variant, attributes } of devices) {
    const exposureTime = Math.floor(startMs + random() * timeSpanMs);

    exposures[variant] = (exposures[variant] ?? 0) + 1;

    events.push({
      type: "exposure",
      experimentKey,
      variant,
      userId,
      ...attributes,
      source: "dev",
      isDev: true,
      timestamp: exposureTime,
    });

    const targetRate = targetRates[variant] ?? 0.2;
    if (random() <= targetRate) {
      const outcomeTime = exposureTime + Math.floor(2000 + random() * 60000);

      outcomes[variant] = (outcomes[variant] ?? 0) + 1;

      events.push({
        type: "outcome",
        experimentKey,
        variant,
        userId,
        ...attributes,
        source: "dev",
        isDev: true,
        timestamp: outcomeTime,
        metric,
        value: 1,
      });
    }
  }

  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

  const actualRates: Record<string, number> = {};
  for (const v of variants) {
    actualRates[v] = (exposures[v] ?? 0) > 0 ? (outcomes[v] ?? 0) / exposures[v]! : 0;
  }

  const baseVariant = variants[0] ?? "A";
  const baseRate = actualRates[baseVariant] ?? 0;
  const liftVsBase: Record<string, string> = {};
  for (const v of variants) {
    if (v === baseVariant) continue;
    const rate = actualRates[v] ?? 0;
    liftVsBase[v] = baseRate > 0 ? (((rate - baseRate) / baseRate) * 100).toFixed(1) : "N/A";
  }

  const rateParts = variants.map((v) => `${v}=${((actualRates[v] ?? 0) * 100).toFixed(1)}%`);
  const liftParts = Object.entries(liftVsBase).map(([v, lift]) => `${v}: ${lift}%`);
  const summaryDesc = `Conversion (${metric}): ${rateParts.join(", ")} (Lift vs ${baseVariant}: ${liftParts.join(", ")})`;

  return {
    experimentKey,
    type: "conversion",
    metric,
    users,
    outsideAudience,
    notEnrolled,
    days,
    exposures,
    outcomes,
    totalEvents: events.length,
    events,
    summary: {
      description: summaryDesc,
      details: {
        actualRates,
        configuredRates: targetRates,
        liftVsBase,
        rateA: actualRates["A"] ?? 0,
        rateB: actualRates["B"] ?? 0,
        configuredRateA: targetRates["A"],
        configuredRateB: targetRates["B"],
        lift: liftVsBase["B"] ?? "N/A",
      },
    },
  };
}

/** The dashboard reads a funnel position from `step`, never from `value`. */
export function generateFunnelEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const {
    experimentKey,
    users = 100,
    days = 14,
    metric = "funnel_step",
    now = Date.now(),
  } = options;

  const variants = resolveMockVariants(options);
  const { devices, outsideAudience, notEnrolled } = mockPopulation(options, variants);
  const customSteps = parseStepList(options.funnelSteps);

  const parsedStepRates = parseVariantStepRateMap(options.stepRates, variants);
  const customRatesA = parseNumberList(options.stepRatesA);
  const customRatesB = parseNumberList(options.stepRatesB);

  const defaultStepRatesA =
    customRatesA ??
    (options.rateA !== undefined
      ? [1.0, Math.max(0.1, options.rateA * 2.5), Math.max(0.05, options.rateA * 1.5), options.rateA]
      : [1.0, 0.65, 0.4, 0.2]);

  const defaultStepRatesB =
    customRatesB ??
    (options.rateB !== undefined
      ? [1.0, Math.max(0.1, options.rateB * 2.5), Math.max(0.05, options.rateB * 1.5), options.rateB]
      : [1.0, 0.76, 0.54, 0.32]);

  const stepConversionMap: Record<string, number[]> = {};
  let stepCount = customSteps?.length ?? 4;

  for (let idx = 0; idx < variants.length; idx++) {
    const v = variants[idx]!;
    if (parsedStepRates?.[v]) {
      stepConversionMap[v] = parsedStepRates[v]!;
    } else if (options[`stepRates${v}`]) {
      stepConversionMap[v] = parseNumberList(options[`stepRates${v}`] as number[] | string) ?? defaultStepRatesB;
    } else if (v === "A") {
      stepConversionMap[v] = defaultStepRatesA;
    } else if (v === "B") {
      stepConversionMap[v] = defaultStepRatesB;
    } else {
      const vRate = typeof options[`rate${v}`] === "number" ? (options[`rate${v}`] as number) : options.rateB;
      stepConversionMap[v] = vRate !== undefined
        ? [1.0, Math.max(0.1, vRate * 2.5), Math.max(0.05, vRate * 1.5), vRate]
        : [1.0, Math.min(0.95, 0.70 + idx * 0.03), Math.min(0.85, 0.46 + idx * 0.04), Math.min(0.7, 0.26 + idx * 0.03)];
    }
    stepCount = Math.max(stepCount, stepConversionMap[v]!.length);
  }

  const events: DashboardEventInput[] = [];
  const startMs = now - days * 24 * 60 * 60 * 1000;
  const timeSpanMs = days * 24 * 60 * 60 * 1000 * 0.95;

  const exposures: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const stepCompletions: Record<string, number[]> = {};

  for (const v of variants) {
    exposures[v] = 0;
    outcomes[v] = 0;
    stepCompletions[v] = new Array<number>(stepCount).fill(0);
  }

  for (const { userId, variant, attributes } of devices) {
    const exposureTime = Math.floor(startMs + random() * timeSpanMs);

    exposures[variant] = (exposures[variant] ?? 0) + 1;

    events.push({
      type: "exposure",
      experimentKey,
      variant,
      userId,
      ...attributes,
      source: "dev",
      isDev: true,
      timestamp: exposureTime,
    });

    const rates = stepConversionMap[variant] ?? defaultStepRatesA;
    const completions = stepCompletions[variant]!;

    let previousTime = exposureTime;
    for (let step = 1; step <= stepCount; step++) {
      const prob = rates[step - 1] ?? rates[rates.length - 1] ?? 0.2;
      if (random() > prob) {
        break;
      }

      completions[step - 1] = (completions[step - 1] ?? 0) + 1;
      const stepTime = previousTime + Math.floor(3000 + random() * 45000);
      previousTime = stepTime;

      outcomes[variant] = (outcomes[variant] ?? 0) + 1;

      events.push({
        type: "outcome",
        experimentKey,
        variant,
        userId,
        ...attributes,
        source: "dev",
        isDev: true,
        timestamp: stepTime,
        metric,
        step,
      });
    }
  }

  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

  const lastIdx = stepCount - 1;
  const finalRates: Record<string, number> = {};
  for (const v of variants) {
    finalRates[v] = (exposures[v] ?? 0) > 0 ? (stepCompletions[v]![lastIdx] ?? 0) / exposures[v]! : 0;
  }

  const rateParts = variants.map((v) => `${v}=${((finalRates[v] ?? 0) * 100).toFixed(1)}%`);
  const summaryDesc = `Funnel (${stepCount} steps${customSteps ? `: ${customSteps.join(" → ")}` : ""}): Final conversion ${rateParts.join(", ")}`;

  return {
    experimentKey,
    type: "funnel",
    metric,
    users,
    outsideAudience,
    notEnrolled,
    days,
    exposures,
    outcomes,
    totalEvents: events.length,
    events,
    summary: {
      description: summaryDesc,
      details: {
        steps: customSteps,
        stepCompletions,
        finalRates,
        stepCompletionsA: stepCompletions["A"],
        stepCompletionsB: stepCompletions["B"],
        finalConversionRateA: finalRates["A"] ?? 0,
        finalConversionRateB: finalRates["B"] ?? 0,
      },
    },
  };
}

export function generateMeanEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const {
    experimentKey,
    users = 100,
    days = 14,
    metric = "revenue",
    now = Date.now(),
  } = options;

  const variants = resolveMockVariants(options);
  const { devices, outsideAudience, notEnrolled } = mockPopulation(options, variants);
  const parsedRates = parseVariantRateMap(options.rates, variants);
  const parsedMeans = parseVariantRateMap(options.means, variants);
  const parsedStds = parseVariantRateMap(options.stds, variants);

  const convProbA = options.rateA !== undefined ? options.rateA : 0.68;
  const convProbB = options.rateB !== undefined ? options.rateB : 0.82;
  const meanA = options.meanA !== undefined ? options.meanA : 24.5;
  const meanB = options.meanB !== undefined ? options.meanB : 34.2;
  const stdA = options.stdA !== undefined ? options.stdA : 8.0;
  const stdB = options.stdB !== undefined ? options.stdB : 10.5;

  const convProbs: Record<string, number> = {};
  const targetMeans: Record<string, number> = {};
  const targetStds: Record<string, number> = {};

  for (let idx = 0; idx < variants.length; idx++) {
    const v = variants[idx]!;
    convProbs[v] =
      parsedRates?.[v] ??
      (typeof options[`rate${v}`] === "number" ? (options[`rate${v}`] as number) : undefined) ??
      (v === "A" ? convProbA : v === "B" ? convProbB : (convProbB ?? 0.80));

    targetMeans[v] =
      parsedMeans?.[v] ??
      (typeof options[`mean${v}`] === "number" ? (options[`mean${v}`] as number) : undefined) ??
      (v === "A" ? meanA : v === "B" ? meanB : (meanB ? meanB * (1 + (idx - 1) * 0.1) : 32.0));

    targetStds[v] =
      parsedStds?.[v] ??
      (typeof options[`std${v}`] === "number" ? (options[`std${v}`] as number) : undefined) ??
      (v === "A" ? stdA : v === "B" ? stdB : (stdB ?? 10.0));
  }

  const events: DashboardEventInput[] = [];
  const startMs = now - days * 24 * 60 * 60 * 1000;
  const timeSpanMs = days * 24 * 60 * 60 * 1000 * 0.95;

  const exposures: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const sums: Record<string, number> = {};

  for (const v of variants) {
    exposures[v] = 0;
    outcomes[v] = 0;
    sums[v] = 0;
  }

  for (const { userId, variant, attributes } of devices) {
    const exposureTime = Math.floor(startMs + random() * timeSpanMs);

    exposures[variant] = (exposures[variant] ?? 0) + 1;

    events.push({
      type: "exposure",
      experimentKey,
      variant,
      userId,
      ...attributes,
      source: "dev",
      isDev: true,
      timestamp: exposureTime,
    });

    const conversionProb = convProbs[variant] ?? convProbA;
    if (random() <= conversionProb) {
      const count = 1 + (random() < 0.3 ? 1 : 0) + (random() < 0.1 ? 1 : 0);
      let prevTime = exposureTime;

      for (let c = 0; c < count; c++) {
        const outcomeTime = prevTime + Math.floor(5000 + random() * 120000);
        prevTime = outcomeTime;

        const tMean = targetMeans[variant] ?? meanA;
        const tStd = targetStds[variant] ?? stdA;
        const rawValue = Math.max(0.1, randomNormal(random, tMean, tStd));
        const val = Math.round(rawValue * 100) / 100;

        outcomes[variant] = (outcomes[variant] ?? 0) + 1;
        sums[variant] = (sums[variant] ?? 0) + val;

        events.push({
          type: "outcome",
          experimentKey,
          variant,
          userId,
          ...attributes,
          source: "dev",
          isDev: true,
          timestamp: outcomeTime,
          metric,
          value: val,
        });
      }
    }
  }

  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

  const actualMeans: Record<string, number> = {};
  for (const v of variants) {
    actualMeans[v] = (exposures[v] ?? 0) > 0 ? (sums[v] ?? 0) / exposures[v]! : 0;
  }

  const baseVariant = variants[0] ?? "A";
  const baseMean = actualMeans[baseVariant] ?? 0;
  const liftVsBase: Record<string, string> = {};
  for (const v of variants) {
    if (v === baseVariant) continue;
    const m = actualMeans[v] ?? 0;
    liftVsBase[v] = baseMean > 0 ? (((m - baseMean) / baseMean) * 100).toFixed(1) : "N/A";
  }

  const meanParts = variants.map((v) => `${v}=$${(actualMeans[v] ?? 0).toFixed(2)}`);
  const liftParts = Object.entries(liftVsBase).map(([v, lift]) => `${v}: ${lift}%`);
  const summaryDesc = `Mean value per exposed user: ${meanParts.join(", ")} (Lift vs ${baseVariant}: ${liftParts.join(", ")})`;

  return {
    experimentKey,
    type: "mean",
    metric,
    users,
    outsideAudience,
    notEnrolled,
    days,
    exposures,
    outcomes,
    totalEvents: events.length,
    events,
    summary: {
      description: summaryDesc,
      details: {
        actualMeans,
        targetMeans,
        liftVsBase,
        meanPerUserA: actualMeans["A"] ?? 0,
        meanPerUserB: actualMeans["B"] ?? 0,
        totalSumA: sums["A"] ?? 0,
        totalSumB: sums["B"] ?? 0,
        configuredMeanA: targetMeans["A"] ?? meanA,
        configuredMeanB: targetMeans["B"] ?? meanB,
        lift: liftVsBase["B"] ?? "N/A",
      },
    },
  };
}

export function generateRatioEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const {
    experimentKey,
    users = 100,
    days = 14,
    metric = "clicks",
    now = Date.now(),
  } = options;

  const denominatorMetric = options.denom ?? `${metric}_impressions`;
  const numeratorMetric = metric;

  const variants = resolveMockVariants(options);
  const { devices, outsideAudience, notEnrolled } = mockPopulation(options, variants);
  const parsedRates = parseVariantRateMap(options.rates, variants);

  const clickProbA = options.rateA !== undefined ? options.rateA : 0.16;
  const clickProbB = options.rateB !== undefined ? options.rateB : 0.28;

  const clickProbs: Record<string, number> = {};
  for (let idx = 0; idx < variants.length; idx++) {
    const v = variants[idx]!;
    clickProbs[v] =
      parsedRates?.[v] ??
      (typeof options[`rate${v}`] === "number" ? (options[`rate${v}`] as number) : undefined) ??
      (v === "A" ? clickProbA : v === "B" ? clickProbB : (clickProbB ?? 0.25));
  }

  const events: DashboardEventInput[] = [];
  const startMs = now - days * 24 * 60 * 60 * 1000;
  const timeSpanMs = days * 24 * 60 * 60 * 1000 * 0.95;

  const exposures: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const totalDenom: Record<string, number> = {};
  const totalNum: Record<string, number> = {};

  for (const v of variants) {
    exposures[v] = 0;
    outcomes[v] = 0;
    totalDenom[v] = 0;
    totalNum[v] = 0;
  }

  for (const { userId, variant, attributes } of devices) {
    const exposureTime = Math.floor(startMs + random() * timeSpanMs);

    exposures[variant] = (exposures[variant] ?? 0) + 1;

    events.push({
      type: "exposure",
      experimentKey,
      variant,
      userId,
      ...attributes,
      source: "dev",
      isDev: true,
      timestamp: exposureTime,
    });

    const impressions = Math.floor(5 + random() * 11);
    totalDenom[variant] = (totalDenom[variant] ?? 0) + impressions;

    let prevTime = exposureTime;
    for (let imp = 1; imp <= impressions; imp++) {
      const impTime = prevTime + Math.floor(2000 + random() * 30000);
      prevTime = impTime;

      outcomes[variant] = (outcomes[variant] ?? 0) + 1;

      events.push({
        type: "outcome",
        experimentKey,
        variant,
        userId,
        ...attributes,
        source: "dev",
        isDev: true,
        timestamp: impTime,
        metric: denominatorMetric,
        value: 1,
      });

      const clickProb = clickProbs[variant] ?? clickProbA;
      if (random() <= clickProb) {
        totalNum[variant] = (totalNum[variant] ?? 0) + 1;
        outcomes[variant] = (outcomes[variant] ?? 0) + 1;

        events.push({
          type: "outcome",
          experimentKey,
          variant,
          userId,
          ...attributes,
          source: "dev",
          isDev: true,
          timestamp: impTime + Math.floor(500 + random() * 4000),
          metric: numeratorMetric,
          value: 1,
        });
      }
    }
  }

  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

  const ratios: Record<string, number> = {};
  for (const v of variants) {
    const d = totalDenom[v] ?? 0;
    ratios[v] = d > 0 ? (totalNum[v] ?? 0) / d : 0;
  }

  const baseVariant = variants[0] ?? "A";
  const baseRatio = ratios[baseVariant] ?? 0;
  const liftVsBase: Record<string, string> = {};
  for (const v of variants) {
    if (v === baseVariant) continue;
    const r = ratios[v] ?? 0;
    liftVsBase[v] = baseRatio > 0 ? (((r - baseRatio) / baseRatio) * 100).toFixed(1) : "N/A";
  }

  const ratioParts = variants.map((v) => `${v}=${((ratios[v] ?? 0) * 100).toFixed(1)}%`);
  const liftParts = Object.entries(liftVsBase).map(([v, lift]) => `${v}: ${lift}%`);
  const summaryDesc = `Ratio (${numeratorMetric} / ${denominatorMetric}): ${ratioParts.join(", ")} (Lift vs ${baseVariant}: ${liftParts.join(", ")})`;

  return {
    experimentKey,
    type: "ratio",
    metric: numeratorMetric,
    users,
    outsideAudience,
    notEnrolled,
    days,
    exposures,
    outcomes,
    totalEvents: events.length,
    events,
    summary: {
      description: summaryDesc,
      details: {
        denominatorMetric,
        numeratorMetric,
        ratios,
        clickProbs,
        liftVsBase,
        totalDenominatorA: totalDenom["A"] ?? 0,
        totalDenominatorB: totalDenom["B"] ?? 0,
        totalNumeratorA: totalNum["A"] ?? 0,
        totalNumeratorB: totalNum["B"] ?? 0,
        ratioA: ratios["A"] ?? 0,
        ratioB: ratios["B"] ?? 0,
        configuredRatioA: clickProbs["A"] ?? clickProbA,
        configuredRatioB: clickProbs["B"] ?? clickProbB,
      },
    },
  };
}

export function generateRetentionEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const {
    experimentKey,
    users = 100,
    days = 14,
    metric = "retention",
    now = Date.now(),
  } = options;

  const variants = resolveMockVariants(options);
  const { devices, outsideAudience, notEnrolled } = mockPopulation(options, variants);
  const customMilestones = parseNumberList(options.milestones);
  const customRatesA = parseRateMap(options.ratesA);
  const customRatesB = parseRateMap(options.ratesB);

  const retentionMilestones = (
    customMilestones ?? [1, 3, 7, 14, 30]
  ).filter((d) => d <= days);

  if (retentionMilestones.length === 0) {
    retentionMilestones.push(1);
  }

  const defaultRatesA: Record<number, number> = {
    1: options.rateA !== undefined ? options.rateA : 0.52,
    3: options.rateA !== undefined ? options.rateA * 0.7 : 0.36,
    7: options.rateA !== undefined ? options.rateA * 0.46 : 0.24,
    14: options.rateA !== undefined ? options.rateA * 0.3 : 0.16,
    30: options.rateA !== undefined ? options.rateA * 0.2 : 0.1,
  };
  const defaultRatesB: Record<number, number> = {
    1: options.rateB !== undefined ? options.rateB : 0.65,
    3: options.rateB !== undefined ? options.rateB * 0.75 : 0.49,
    7: options.rateB !== undefined ? options.rateB * 0.55 : 0.36,
    14: options.rateB !== undefined ? options.rateB * 0.4 : 0.26,
    30: options.rateB !== undefined ? options.rateB * 0.28 : 0.18,
  };

  const variantRatesMap: Record<string, Record<number, number>> = {};
  for (let idx = 0; idx < variants.length; idx++) {
    const v = variants[idx]!;
    if (v === "A") {
      variantRatesMap[v] = customRatesA ?? defaultRatesA;
    } else if (v === "B") {
      variantRatesMap[v] = customRatesB ?? defaultRatesB;
    } else {
      const customRates = parseRateMap(options[`rates${v}`] as Record<number, number> | number[] | string | undefined);
      if (customRates) {
        variantRatesMap[v] = customRates;
      } else {
        const rateBase = (typeof options[`rate${v}`] === "number" ? (options[`rate${v}`] as number) : undefined) ??
          options.rateB ??
          Math.min(0.85, 0.58 + idx * 0.04);
        variantRatesMap[v] = {
          1: rateBase,
          3: rateBase * 0.74,
          7: rateBase * 0.54,
          14: rateBase * 0.39,
          30: rateBase * 0.27,
        };
      }
    }
  }

  const events: DashboardEventInput[] = [];
  const startMs = now - days * 24 * 60 * 60 * 1000;
  const timeSpanMs = days * 24 * 60 * 60 * 1000 * 0.9;

  const exposures: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const retainedCounts: Record<string, Record<number, number>> = {};

  for (const v of variants) {
    exposures[v] = 0;
    outcomes[v] = 0;
    retainedCounts[v] = {};
    for (const m of retentionMilestones) {
      retainedCounts[v]![m] = 0;
    }
  }

  for (const { userId, variant, attributes } of devices) {
    const exposureTime = Math.floor(startMs + random() * timeSpanMs);

    exposures[variant] = (exposures[variant] ?? 0) + 1;

    events.push({
      type: "exposure",
      experimentKey,
      variant,
      userId,
      ...attributes,
      source: "dev",
      isDev: true,
      timestamp: exposureTime,
    });

    const rates = variantRatesMap[variant] ?? defaultRatesA;
    const counts = retainedCounts[variant]!;

    for (const milestone of retentionMilestones) {
      const prob = rates[milestone] ?? 0.2;
      const targetTime =
        exposureTime +
        milestone * 24 * 60 * 60 * 1000 +
        Math.floor(random() * 3600000);

      if (targetTime <= now && random() <= prob) {
        counts[milestone] = (counts[milestone] ?? 0) + 1;
        outcomes[variant] = (outcomes[variant] ?? 0) + 1;

        events.push({
          type: "outcome",
          experimentKey,
          variant,
          userId,
          ...attributes,
          source: "dev",
          isDev: true,
          timestamp: targetTime,
          metric,
        });
      }
    }
  }

  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

  const d1Rates: Record<string, number> = {};
  for (const v of variants) {
    const exp = exposures[v] ?? 0;
    d1Rates[v] = exp > 0 ? (retainedCounts[v]![1] ?? 0) / exp : 0;
  }

  const d1Parts = variants.map((v) => `${v}=${((d1Rates[v] ?? 0) * 100).toFixed(1)}%`);
  const summaryDesc = `Retention (Day 1): ${d1Parts.join(", ")}`;

  return {
    experimentKey,
    type: "retention",
    metric,
    users,
    outsideAudience,
    notEnrolled,
    days,
    exposures,
    outcomes,
    totalEvents: events.length,
    events,
    summary: {
      description: summaryDesc,
      details: {
        milestones: retentionMilestones,
        retainedCounts,
        d1Rates,
        retainedCountsA: retainedCounts["A"],
        retainedCountsB: retainedCounts["B"],
        day1RetentionA: d1Rates["A"] ?? 0,
        day1RetentionB: d1Rates["B"] ?? 0,
      },
    },
  };
}

/** Parses multi-metric config e.g. "cta_click:conversion,revenue:mean,steps:funnel" */
function parseMultiMetrics(
  config: string
): Array<{ name: string; type: MockType }> {
  return config
    .split(",")
    .map((entry) => {
      const [name, rawType] = entry.trim().split(":");
      if (!name) return null;
      const typeStr = (rawType?.trim().toLowerCase() || "conversion") as MockType;
      const type = MOCK_TYPES.includes(typeStr) ? typeStr : "conversion";
      return { name: name.trim(), type };
    })
    .filter((m): m is { name: string; type: MockType } => m !== null);
}

/** With several `metrics`, exposures come from the first metric only; the others add outcomes. */
export function generateMockEvents(
  options: MockOptions,
  random = createRandom(options.seed ?? Date.now())
): MockGenerationResult {
  const variants = resolveMockVariants(options);

  if (options.metrics) {
    const metricDefs = parseMultiMetrics(options.metrics);
    if (metricDefs.length > 1) {
      const allEvents: DashboardEventInput[] = [];
      const totalOutcomes: Record<string, number> = {};
      for (const v of variants) totalOutcomes[v] = 0;
      let exposures: Record<string, number> = {};
      let outsideAudience = 0;
      let notEnrolled = 0;
      const subSummaries: string[] = [];

      for (let i = 0; i < metricDefs.length; i++) {
        const def = metricDefs[i]!;
        const subResult = generateMockEvents(
          {
            ...options,
            metrics: undefined,
            metric: def.name,
            type: def.type,
          },
          createRandom((options.seed ?? 12345) + i * 1000)
        );

        if (i === 0) {
          exposures = subResult.exposures;
          outsideAudience = subResult.outsideAudience;
          notEnrolled = subResult.notEnrolled;
          allEvents.push(...subResult.events);
        } else {
          allEvents.push(...subResult.events.filter((e) => e.type === "outcome"));
        }
        for (const v of Object.keys(subResult.outcomes)) {
          totalOutcomes[v] = (totalOutcomes[v] ?? 0) + (subResult.outcomes[v] ?? 0);
        }
        subSummaries.push(`${def.name} (${def.type})`);
      }

      allEvents.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));

      let finalEvents = allEvents;
      if (options.events && options.events > 0 && options.events < allEvents.length) {
        finalEvents = allEvents.slice(0, options.events);
      }

      return {
        experimentKey: options.experimentKey,
        type: metricDefs[0]!.type,
        metric: metricDefs.map((m) => m.name).join(", "),
        users: options.users ?? 100,
        outsideAudience,
        notEnrolled,
        days: options.days ?? 14,
        exposures,
        outcomes: totalOutcomes,
        totalEvents: finalEvents.length,
        events: finalEvents,
        summary: {
          description: `Multi-metric simulation (${subSummaries.join(", ")}): ${finalEvents.length} total events generated across ${options.users ?? 100} users`,
          details: {
            metrics: metricDefs,
          },
        },
      };
    }
  }

  let result: MockGenerationResult;
  switch (options.type) {
    case "conversion":
      result = generateConversionEvents(options, random);
      break;
    case "funnel":
      result = generateFunnelEvents(options, random);
      break;
    case "mean":
      result = generateMeanEvents(options, random);
      break;
    case "ratio":
      result = generateRatioEvents(options, random);
      break;
    case "retention":
      result = generateRetentionEvents(options, random);
      break;
    default:
      throw new Error(
        `Unknown mock type: ${(options as { type: string }).type}. Supported types: ${MOCK_TYPES.join(", ")}`
      );
  }

  if (options.events && options.events > 0 && options.events < result.events.length) {
    const cappedEvents = result.events.slice(0, options.events);
    const outcomes: Record<string, number> = {};
    for (const v of Object.keys(result.exposures)) {
      outcomes[v] = cappedEvents.filter(
        (e) => e.type === "outcome" && e.variant === v
      ).length;
    }
    return {
      ...result,
      outcomes,
      totalEvents: cappedEvents.length,
      events: cappedEvents,
    };
  }

  return result;
}

/** The device attributes a generated event carries, as an Exposure sends them. */
function deviceAttributesOf(event: DashboardEventInput): Partial<MockDeviceAttributes> {
  const { platform, appVersion, osVersion, locale, channel, isEmbedded } = event;
  return {
    ...(platform !== undefined ? { platform } : {}),
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...(osVersion !== undefined ? { osVersion } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(isEmbedded !== undefined ? { isEmbedded } : {}),
  };
}

/**
 * Splits generated events as the dashboard stores them. Each run uses fresh devices, because App Events
 * survive a reset. Source `mock` and `isDev` mark development data, which results count only with dev included.
 */
export function toMockUploads(
  events: DashboardEventInput[],
  configVersion: number,
  newId: () => string = randomUUID
): { exposures: ExposureInput[]; appEvents: AppEventInput[] } {
  const devices = new Map<string, string>();
  const deviceOf = (userId = "") => {
    let deviceId = devices.get(userId);
    if (!deviceId) {
      deviceId = newId();
      devices.set(userId, deviceId);
    }
    return deviceId;
  };

  const exposures: ExposureInput[] = [];
  const appEvents: AppEventInput[] = [];
  for (const event of events) {
    const deviceId = deviceOf(event.userId);
    const timestamp = event.timestamp ?? Date.now();
    if (event.type === "outcome" && event.metric) {
      appEvents.push({
        event_id: newId(),
        event_name: event.metric,
        timestamp: new Date(timestamp).toISOString(),
        device_id: deviceId,
        platform: event.platform ?? "ios",
        data: {
          experimentKey: event.experimentKey,
          variant: event.variant,
          ...(event.value !== undefined ? { value: event.value } : {}),
          ...(event.step !== undefined ? { step: event.step } : {}),
          isDev: true,
        },
      });
    } else if (event.type === "exposure") {
      exposures.push({
        type: "exposure",
        id: newId(),
        experimentKey: event.experimentKey,
        variant: event.variant,
        deviceId,
        source: "mock",
        isDev: true,
        configVersion,
        timestamp,
        ...deviceAttributesOf(event),
      });
    }
  }
  return { exposures, appEvents };
}
