import type { ScreenTrigger } from "../cli/domain/screen-graph";
import type { Rect } from "../types/screen-map";
import type { UiElement } from "./device";

import { triggerTestId } from "../cli/domain/trigger-anchor";

export { triggerTestId };

/**
 * Clips a normalized frame to the screen. One filling the screen is a container, and one wholly
 * off-screen is dropped. Only a clipped side is recomputed, so an on-screen box keeps its exact size.
 */
export function normalize(frame: UiElement["frame"]): Rect | null {
  if (frame.width <= 0 || frame.height <= 0) return null;
  if (frame.width > 0.98 && frame.height > 0.9) return null;
  const left = Math.max(frame.x, 0);
  const top = Math.max(frame.y, 0);
  const right = Math.min(frame.x + frame.width, 1);
  const bottom = Math.min(frame.y + frame.height, 1);
  if (right <= left || bottom <= top) return null;
  const w = left === frame.x && right === frame.x + frame.width ? frame.width : right - left;
  const h = top === frame.y && bottom === frame.y + frame.height ? frame.height : bottom - top;
  return { x: left, y: top, w, h };
}

function matchesText(element: UiElement, needle: string): boolean {
  const haystack = [element.label, element.text].filter(Boolean).join(" ").toLowerCase();
  return haystack.length > 0 && haystack.includes(needle.toLowerCase());
}

/** A button repeated in every list row matches once per row; the first row is the one to point at. */
function topmostFirst(a: UiElement, b: UiElement): number {
  return a.frame.y - b.frame.y || a.frame.x - b.frame.x;
}

/**
 * Matches by exact test id, then the scanned `testID`, then visible text, where the smallest match wins.
 * Every trigger but an automatic one tries a step before any moves on; one element anchors one trigger.
 */
export function resolveAnchors(
  triggers: ScreenTrigger[],
  elements: UiElement[]
): Record<string, Rect> {
  const anchors: Record<string, Rect> = {};
  if (elements.length === 0) return anchors;

  const taken = new Set<UiElement>();
  const interactive = triggers.filter((trigger) => trigger.emission !== "automatic");

  const claimFirst = (
    trigger: ScreenTrigger,
    candidates: UiElement[],
    via: NonNullable<Rect["via"]>
  ): void => {
    for (const element of candidates) {
      if (taken.has(element)) continue;
      const rect = normalize(element.frame);
      if (!rect) continue;
      anchors[trigger.id] = { ...rect, via };
      taken.add(element);
      return;
    }
  };

  const byTestId = (trigger: ScreenTrigger, testId: string | undefined): void => {
    if (anchors[trigger.id] || !testId) return;
    const candidates = elements.filter((element) => element.testId === testId).sort(topmostFirst);
    claimFirst(trigger, candidates, "testId");
  };

  for (const trigger of interactive) byTestId(trigger, triggerTestId(trigger.metric, trigger.anchor));
  for (const trigger of interactive) byTestId(trigger, trigger.testId);

  for (const trigger of interactive) {
    if (anchors[trigger.id]) continue;
    const text = trigger.text;
    if (text === undefined || text.length < 2) continue;
    const candidates = elements
      .filter((element) => matchesText(element, text))
      .sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height);
    claimFirst(trigger, candidates, "text");
  }

  return anchors;
}
