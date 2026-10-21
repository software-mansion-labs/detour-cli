import type { MockFlags } from "./mock";

type MockArgFlags = Omit<MockFlags, "yes" | "json" | "force">;

/** The first string among `names`: citty keeps a flag under the spelling typed, camelCase or kebab-case. */
function stringArg(args: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/** Parsed with `parse`; absent when the flag is absent. */
function numberArg(
  args: Record<string, unknown>,
  parse: (raw: string) => number,
  ...names: string[]
): number | undefined {
  const raw = stringArg(args, ...names);
  return raw === undefined ? undefined : parse(raw);
}

const STRING_FLAGS: Record<string, string[]> = {
  id: ["id"],
  type: ["type"],
  variants: ["variants"],
  weights: ["weights", "variantWeights", "variant-weights"],
  rates: ["rates"],
  means: ["means"],
  stds: ["stds"],
  metric: ["metric"],
  denom: ["denom", "denominator"],
  metrics: ["metrics"],
  funnelSteps: ["funnelSteps", "funnel-steps"],
  stepRates: ["stepRates", "step-rates"],
  stepRatesA: ["stepRatesA", "step-rates-a"],
  stepRatesB: ["stepRatesB", "step-rates-b"],
  stepRatesC: ["stepRatesC", "step-rates-c"],
  milestones: ["milestones"],
};

const INTEGER_FLAGS: Record<string, string[]> = {
  users: ["users"],
  days: ["days"],
  events: ["events"],
};

const DECIMAL_FLAGS: Record<string, string[]> = {
  split: ["split"],
  rateA: ["rateA", "rate-a"],
  rateB: ["rateB", "rate-b"],
  rateC: ["rateC", "rate-c"],
  meanA: ["meanA", "mean-a"],
  meanB: ["meanB", "mean-b"],
  meanC: ["meanC", "mean-c"],
  stdA: ["stdA", "std-a"],
  stdB: ["stdB", "std-b"],
  stdC: ["stdC", "std-c"],
};

/** The `mock` flags as `runMockCommand` takes them, with every documented spelling read. */
export function mockFlagsFromArgs(args: Record<string, unknown>): MockArgFlags {
  const flags: MockArgFlags = {};
  for (const [flag, names] of Object.entries(STRING_FLAGS)) {
    const value = stringArg(args, ...names);
    if (value !== undefined) flags[flag] = value;
  }
  for (const [flag, names] of Object.entries(INTEGER_FLAGS)) {
    const value = numberArg(args, (raw) => parseInt(raw, 10), ...names);
    if (value !== undefined) flags[flag] = value;
  }
  for (const [flag, names] of Object.entries(DECIMAL_FLAGS)) {
    const value = numberArg(args, parseFloat, ...names);
    if (value !== undefined) flags[flag] = value;
  }
  return flags;
}
