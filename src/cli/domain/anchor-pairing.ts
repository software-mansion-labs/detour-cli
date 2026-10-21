import { VARIANT_FILE_PATTERN, type ScreenTrigger } from "./screen-graph";

import { TRIGGER_ANCHOR_KEY_PATTERN } from "../../runtime/triggerAnchor";

/** A `triggerAnchorProps(metric, key?)` call found in source. */
export type AnchorTag = {
  metric: string;
  key?: string;
  sourceFile: string;
  line: number;
  variant?: string;
};

export type AnchorWarningId =
  | "anchor-no-tag"
  | "anchor-no-call"
  | "anchor-not-literal"
  | "anchor-duplicate-tag"
  | "anchor-invalid-key";

/**
 * A problem pairing a `logOutcome` anchor with its `triggerAnchorProps` tag.
 * Always a warning: none of these may stop a capture.
 */
export type AnchorWarning = {
  id: AnchorWarningId;
  route?: string;
  sourceFile: string;
  line: number;
  message: string;
  fix: string;
};

const KEY_RULE = `${TRIGGER_ANCHOR_KEY_PATTERN}`;

function tagCall(metric: string, key: string | undefined): string {
  return key === undefined
    ? `triggerAnchorProps("${metric}")`
    : `triggerAnchorProps("${metric}", "${key}")`;
}

export function notLiteralWarning(sourceFile: string, line: number, what: string): AnchorWarning {
  return {
    id: "anchor-not-literal",
    sourceFile,
    line,
    message: `The ${what} at ${sourceFile}:${line} isn't a string literal, so capture can't pair it with its element.`,
    fix: "Use a string literal, or a const declared in the same file, for the metric and the anchor key.",
  };
}

export function invalidKeyWarning(sourceFile: string, line: number, key: string): AnchorWarning {
  return {
    id: "anchor-invalid-key",
    sourceFile,
    line,
    message: `The anchor key "${key}" at ${sourceFile}:${line} doesn't match ${KEY_RULE}, so the SDK ignores it.`,
    fix: "Use lowercase letters, digits, _ and -, up to 32 characters.",
  };
}

/** Where a file sits among variant siblings: `Home.A.tsx` and `Home.B.tsx` share a group. */
function variantGroup(item: { sourceFile: string; variant?: string }): string | null {
  if (item.variant === undefined) return null;
  const slash = item.sourceFile.lastIndexOf("/");
  const base = VARIANT_FILE_PATTERN.exec(item.sourceFile.slice(slash + 1))?.[1];
  return base === undefined ? null : `${item.sourceFile.slice(0, slash + 1)}${base}`;
}

/** Two arms of one experiment never render together; anything else might. */
function canRenderTogether(
  a: { sourceFile: string; variant?: string },
  b: { sourceFile: string; variant?: string }
): boolean {
  const group = variantGroup(a);
  return group === null || group !== variantGroup(b) || a.variant === b.variant;
}

const at = (item: { sourceFile: string; line: number }): string => `${item.sourceFile}:${item.line}`;

/** Pairs every keyed trigger with a tag on `(metric, key)` across everything one screen renders. */
export function pairAnchors(
  route: string,
  triggers: ScreenTrigger[],
  tags: AnchorTag[]
): AnchorWarning[] {
  const warnings: AnchorWarning[] = [];

  for (const trigger of triggers) {
    if (trigger.anchor === undefined) continue;
    const paired = tags.some(
      (tag) =>
        tag.metric === trigger.metric && tag.key === trigger.anchor && canRenderTogether(tag, trigger)
    );
    if (paired) continue;
    warnings.push({
      id: "anchor-no-tag",
      route,
      sourceFile: trigger.sourceFile,
      line: trigger.line,
      message: `The "${trigger.metric}" trigger at ${at(trigger)} has anchor "${trigger.anchor}", but nothing on ${route} is tagged ${tagCall(trigger.metric, trigger.anchor)}.`,
      fix: `Add {...${tagCall(trigger.metric, trigger.anchor)}} to the element that fires it.`,
    });
  }

  for (const tag of tags) {
    if (tag.key === undefined) continue;
    const paired = triggers.some(
      (trigger) =>
        trigger.metric === tag.metric && trigger.anchor === tag.key && canRenderTogether(tag, trigger)
    );
    if (paired) continue;
    warnings.push({
      id: "anchor-no-call",
      route,
      sourceFile: tag.sourceFile,
      line: tag.line,
      message: `${tagCall(tag.metric, tag.key)} at ${at(tag)} has no "${tag.metric}" trigger with anchor "${tag.key}" on ${route}.`,
      fix: `Pass anchor: "${tag.key}" to the logOutcome call it belongs to, or drop the key.`,
    });
  }

  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i]!;
    const earlier = tags
      .slice(0, i)
      .find(
        (other) => other.metric === tag.metric && other.key === tag.key && canRenderTogether(other, tag)
      );
    if (!earlier) continue;
    warnings.push({
      id: "anchor-duplicate-tag",
      route,
      sourceFile: tag.sourceFile,
      line: tag.line,
      message: `${tagCall(tag.metric, tag.key)} is used more than once on ${route} (${at(earlier)} and ${at(tag)}), so capture can box only one of them.`,
      fix: `Give each element its own key, e.g. ${tagCall(tag.metric, "hero")}, and pass the same anchor to its logOutcome call.`,
    });
  }

  return warnings;
}
