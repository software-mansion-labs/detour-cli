/**
 * The docblock `detour-experiments conclude` writes at the top of the restored component:
 * which arm won, when, and the evidence it won on.
 */

export type ConclusionEvidence = {
  metric?: string;
  /** Conversion rate per variant letter. Keyed by letter so C is C's rate, not A's. */
  rates?: Record<string, number>;
  /** Exposure count per variant letter. */
  exposures?: Record<string, number>;
  /** Lift of the winning arm over control. Omitted when the control won. */
  lift?: number;
  n?: number;
  pValue?: number;
};

const CONCLUDED_DOCBLOCK_RE = /\/\*[\s\S]*?\bConcluded experiment\b/;
const USE_DIRECTIVE_LINE =
  /^(?:[^\S\r\n]*(["'])use (?:client|strict)\1;?[^\S\r\n]*\r?\n?)/;

export function hasConcludedDocblock(source: string): boolean {
  return CONCLUDED_DOCBLOCK_RE.test(source.slice(0, 4096));
}

/** Insert the concluded-experiment comment after `"use client"` / `"use strict"` if present. */
export function prependSuggestedDocblock(source: string, docblock: string): string {
  const block = docblock.endsWith("\n") ? docblock : `${docblock}\n`;
  let offset = 0;
  let rest = source;
  while (true) {
    const match = USE_DIRECTIVE_LINE.exec(rest);
    if (!match) break;
    offset += match[0].length;
    rest = rest.slice(match[0].length);
  }
  return source.slice(0, offset) + block + source.slice(offset);
}

function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function buildSuggestedDocblock({
  experimentKey,
  winner,
  date = new Date().toISOString().split("T")[0]!,
  evidence,
}: {
  experimentKey: string;
  winner: string;
  date?: string | undefined;
  evidence?: ConclusionEvidence | null | undefined;
}): string {
  const lines: string[] = [
    "/**",
    ` * Concluded experiment ${experimentKey} (winner: Variant ${winner}) on ${date}.`,
  ];

  const rates = evidence?.rates ?? {};
  const letters = Object.keys(rates).sort();
  const counts = Object.values(evidence?.exposures ?? {});

  if (counts.length > 0 && counts.every((count) => count === 0)) {
    lines.push(" *");
    lines.push(" * Concluded before any exposure was counted, so there is no result to compare the variants on.");
  } else if (
    evidence &&
    (letters.length > 0 || evidence.lift !== undefined || evidence.n !== undefined)
  ) {
    const winnerRate = rates[winner];
    const others = letters.filter((letter) => letter !== winner);

    const parts: string[] = [];
    if (evidence.lift !== undefined) {
      parts.push(`${evidence.lift > 0 ? "+" : ""}${(evidence.lift * 100).toFixed(1)}%`);
    }
    if (evidence.n !== undefined) {
      parts.push(`n=${evidence.n}`);
    }
    if (evidence.pValue !== undefined) {
      parts.push(`p=${evidence.pValue.toFixed(4)}`);
    }

    const statsDetail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    const metricStr = evidence.metric ? ` for metric "${evidence.metric}"` : "";

    if (winnerRate !== undefined && others.length === 1) {
      lines.push(" *");
      lines.push(
        ` * Variant ${winner} converted at ${formatRate(winnerRate)} vs ${formatRate(rates[others[0]!]!)}${statsDetail}${metricStr}.`
      );
    } else if (winnerRate !== undefined) {
      lines.push(" *");
      lines.push(
        ` * Variant ${winner} converted at ${formatRate(winnerRate)}${statsDetail}${metricStr}.`
      );
      if (others.length > 0) {
        lines.push(
          ` * Other variants: ${others.map((letter) => `${letter} ${formatRate(rates[letter]!)}`).join(", ")}.`
        );
      }
    } else if (parts.length > 0) {
      lines.push(" *");
      lines.push(` * Outcome: Variant ${winner} won${statsDetail}${metricStr}.`);
    }
  }

  lines.push(" */");
  return lines.join("\n");
}
