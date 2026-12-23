import fs from "node:fs";
import path from "node:path";
import {
  Node,
  Project,
  ScriptKind,
  SyntaxKind,
  type CallExpression,
  type Identifier,
  type JsxOpeningElement,
  type JsxSelfClosingElement,
  type SourceFile,
} from "ts-morph";
import {
  invalidKeyWarning,
  notLiteralWarning,
  pairAnchors,
  type AnchorTag,
  type AnchorWarning,
} from "./anchor-pairing";
import { isValidTriggerAnchorKey } from "./trigger-anchor";
import type { Platform } from "../../mcp/device";
import { APP_MAP_KEY, type VariantLetter } from "../../types/screen-map";
import { PACKAGE_NAME } from "../../constants";
import { defineCallName, unwrap } from "./registry";

type RouteId = string;

/**
 * An experiment the graph can place on screens, with paths relative to the plan's root. A screen
 * mounts it when it reaches any of `files`.
 */
export type PlanExperiment = {
  key: string;
  exposure: "mount" | "manual";
  variants: VariantLetter[];
  metrics: string[];
  /** Variant letter to file; empty for a code-level experiment. */
  paths: Record<string, string>;
  files: string[];
};

/** Where a flag's hook is called, relative to the plan's root. */
export type FlagSite = {
  flagKey: string;
  file: string;
  line: number;
  /** The flag's declared variants: capture makes one pass per letter. */
  variants: VariantLetter[];
  /** The flag's declared default. */
  defaultVariant?: string;
};

type ScreenRoute = {
  id: RouteId;
  route: RouteId;
  title: string;
  sourceFile: string;
};

type ScreenEdge = {
  from: RouteId;
  to: RouteId;
  kind: "link" | "imperative";
  trigger?: string;
  experimentKey?: string;
  variant?: VariantLetter;
  /** As on `ScreenTrigger`: the experiment whose arm `variant` is, for a link in a variant file. */
  variantOf?: string;
  sourceFile: string;
  line: number;
};

/** `unknown`: the scan found neither an `on*` handler nor an effect that reaches the call. */
type TriggerEmission = "interaction" | "automatic" | "unknown";

export type ScreenTrigger = {
  id: string;
  metric: string;
  type: "outcome" | "exposure";
  emission: TriggerEmission;
  label: string;
  text?: string;
  testId?: string;
  /**
   * The key that tells this trigger apart from others for the same metric on one screen.
   * Capture looks for `detour-experiments-trigger:<metric>:<anchor>` first.
   */
  anchor?: string;
  experimentKey?: string;
  variant?: VariantLetter;
  /**
   * The experiment whose arm `variant` is, when the trigger sits in a variant file. The letter
   * alone cannot say whether that arm is on screen.
   */
  variantOf?: string;
  sourceFile: string;
  line: number;
};

/**
 * What a capture run is focused on: an experiment, placed by the files that reference its
 * declaration, a flag, placed by its hook call sites, or the whole App, which has no focus.
 */
export type CaptureTarget =
  | { kind: "experiment"; key: string; experiment: PlanExperiment }
  | { kind: "flag"; key: string; sites: FlagSite[] }
  | { kind: "app"; key: typeof APP_MAP_KEY };

/** The target of `capture --app`. */
export const APP_TARGET: CaptureTarget = { kind: "app", key: APP_MAP_KEY };

type ScreenPlanExperiment = {
  key: string;
  variants: VariantLetter[];
  kind: "experiment" | "flag";
  /**
   * Which arm a non-focused flag should be pinned to while shooting something
   * else. Plan-only: `runCapture` strips it before the map goes on the wire.
   */
  defaultVariant?: VariantLetter;
};

export type ScreenPlanScreen = {
  id: RouteId;
  route: RouteId;
  title: string;
  sourceFile: string;
  /** In a plan of the whole App, `focus` is a screen that hosts any experiment or flag. */
  role: "focus" | "neighbour";
  experiments: ScreenPlanExperiment[];
  triggers: ScreenTrigger[];
};

export type ScreenPlan = {
  /** `APP_MAP_KEY` for a plan of the whole App. */
  experimentKey: string;
  targetKind: CaptureTarget["kind"];
  screens: ScreenPlanScreen[];
  edges: ScreenEdge[];
  unresolvedParams: Array<{ route: RouteId; params: string[] }>;
  /** Anchor keys that couldn't be paired with their tag. Warnings only. */
  anchorWarnings?: AnchorWarning[];
};

const ROUTE_FILE = /\.(tsx|ts|jsx|js)$/;
export const VARIANT_FILE_PATTERN = /^(.+)\.([A-Z])\.(tsx|jsx)$/;
const PLATFORM_SUFFIXES = [".web", ".ios", ".android", ".native"];
/** Route files transitively pull in shared UI; past this depth attribution stops being meaningful. */
const IMPORT_DEPTH = 6;

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

function stripPlatformSuffix(name: string): string {
  for (const suffix of PLATFORM_SUFFIXES) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  return name;
}

/**
 * How Metro ranks `file` for a build of `platform`: 0 its own suffix, 1 `.native`, 2 none, and null for
 * a file of another platform, which that build never bundles.
 */
function platformRank(file: string, platform: Platform): number | null {
  const name = path.posix.parse(toPosix(file)).name;
  const suffix = PLATFORM_SUFFIXES.find((candidate) => name.endsWith(candidate));
  if (suffix === undefined) return 2;
  if (suffix === `.${platform}`) return 0;
  return suffix === ".native" ? 1 : null;
}

function titleForRoute(route: RouteId): string {
  if (route === "/") return "Home";
  const segments = route.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  const cleaned = last.replace(/^\[\.\.\./, "").replace(/^\[/, "").replace(/\]$/, "");
  const words = cleaned.replace(/[-_]/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return segments.length > 1
    ? `${label} (${segments.slice(0, -1).join("/")})`
    : label;
}

/**
 * Expo Router file conventions: `index` collapses to its directory, `(group)` segments are organisational
 * only, and `+`-prefixed files and `+api` routes are framework hooks and endpoints, not screens.
 */
export function routeIdForFile(relativeFromApp: string): RouteId | null {
  const parsed = path.posix.parse(relativeFromApp);
  const baseName = stripPlatformSuffix(parsed.name);

  if (baseName.startsWith("_")) return null;
  if (baseName.startsWith("+") || baseName.endsWith("+api")) return null;
  if (VARIANT_FILE_PATTERN.test(`${baseName}.tsx`)) return null;

  const dirSegments = parsed.dir
    .split("/")
    .filter(Boolean)
    .filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")));

  const segments = baseName === "index" ? dirSegments : [...dirSegments, baseName];
  if (segments.length === 0) return "/";
  return `/${segments.join("/")}`;
}

/**
 * The route a file inside the Expo Router app dir would register, or null when
 * the file is outside it or is a `_`-/`+`-prefixed framework file.
 */
export function expoRouterRouteOf(appDir: string, absoluteFile: string): RouteId | null {
  const rel = path.relative(appDir, absoluteFile);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return routeIdForFile(toPosix(rel));
}

function screenNameForRoute(route: RouteId): string {
  const segment = route
    .split("/")
    .filter((s) => s && !s.startsWith("["))
    .pop();
  if (!segment) return "Home";
  return segment
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
}

/** Shared by the scaffold refusal and the doctor check. `cli` is the prefix from `resolveCliCommand`. */
export function routeFileGuidance(cli: string, relativeRouteFile: string, route: RouteId): string {
  const name = screenNameForRoute(route);
  return (
    `\`${relativeRouteFile}\` is an Expo Router route file. Experiments must target a component the route imports. ` +
    `Move the screen into e.g. \`src/screens/${name}.tsx\`, make \`${relativeRouteFile}\` re-export it ` +
    `(\`export { default } from "~/screens/${name}";\`), then run \`${cli} new experiment --component src/screens/${name}.tsx\`.`
  );
}

/**
 * Every route in an Expo Router app directory, with its file relative to `root`. Platform files collapse
 * to one route: the file a `platform` build bundles, or without one the first sorted, which has no suffix.
 */
export function enumerateRoutes(appDir: string | null, root: string, platform?: Platform): ScreenRoute[] {
  if (appDir === null || !fs.existsSync(appDir)) return [];
  const rank = (file: string): number => (platform ? (platformRank(file, platform) ?? Infinity) : 0);
  const files = (fs.readdirSync(appDir, { recursive: true }) as string[])
    .map(toPosix)
    .filter((file) => ROUTE_FILE.test(file) && !file.endsWith(".d.ts") && !file.split("/").includes("node_modules"))
    .filter((file) => rank(file) !== Infinity);

  const byRoute = new Map<RouteId, ScreenRoute>();
  for (const file of files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    const route = routeIdForFile(file);
    if (route === null) continue;
    if (byRoute.has(route)) continue;
    byRoute.set(route, {
      id: route,
      route,
      title: titleForRoute(route),
      sourceFile: toPosix(path.relative(root, path.join(appDir, file))),
    });
  }
  return [...byRoute.values()].sort((a, b) => a.route.localeCompare(b.route));
}

export function routeParams(route: RouteId): string[] {
  return route
    .split("/")
    .filter((segment) => segment.startsWith("["))
    .map((segment) => segment.replace(/^\[\.\.\./, "").replace(/^\[/, "").replace(/\]$/, ""));
}

/** Match a concrete or templated href against the known route patterns. */
export function matchRoute(href: string, routes: RouteId[]): RouteId | null {
  const clean = href.split("?")[0]?.split("#")[0] ?? "";
  if (!clean.startsWith("/")) return null;
  if (routes.includes(clean)) return clean;

  const target = clean.split("/").filter(Boolean);
  let best: RouteId | null = null;
  let bestLiterals = -1;

  for (const route of routes) {
    const pattern = route.split("/").filter(Boolean);
    const rest = pattern.findIndex((segment) => segment.startsWith("[..."));
    if (rest === -1 && pattern.length !== target.length) continue;
    if (rest !== -1 && target.length < rest) continue;

    let literals = 0;
    let ok = true;
    for (let i = 0; i < pattern.length; i += 1) {
      const segment = pattern[i];
      if (segment === undefined) continue;
      if (segment.startsWith("[...")) break;
      if (segment.startsWith("[")) continue;
      if (segment !== target[i]) {
        ok = false;
        break;
      }
      literals += 1;
    }
    if (ok && literals > bestLiterals) {
      best = route;
      bestLiterals = literals;
    }
  }
  return best;
}

/** Quoted strings and `{expressions}` resolve differently, so the kind must survive parsing. */
type JsxAttr =
  | { kind: "string"; value: string }
  | { kind: "expr"; value: string }
  | { kind: "flag" };

type JsxTag = {
  tag: string;
  attrs: Map<string, JsxAttr>;
  index: number;
  line: number;
  selfClosing: boolean;
  end: number;
};

/**
 * Hand-rolled scanner rather than a regex: attribute values nest braces,
 * template literals and quotes, which a regex cannot balance.
 */
export function scanJsxTags(source: string): JsxTag[] {
  const tags: JsxTag[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== "<") continue;
    const next = source[i + 1];
    if (next === undefined || !/[A-Za-z]/.test(next)) continue;

    let j = i + 1;
    while (j < source.length && /[A-Za-z0-9_.]/.test(source[j] ?? "")) j += 1;
    const tag = source.slice(i + 1, j);
    if (!/^[A-Z]/.test(tag) && !tag.includes(".")) continue;

    let depth = 0;
    let quote: string | null = null;
    let k = j;
    for (; k < source.length; k += 1) {
      const ch = source[k];
      if (quote !== null) {
        if (ch === "\\") k += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      else if (ch === ">" && depth <= 0) break;
    }
    if (k >= source.length) continue;

    const raw = source.slice(j, k);
    const selfClosing = raw.trimEnd().endsWith("/");
    tags.push({
      tag,
      attrs: parseJsxAttrs(selfClosing ? raw.trimEnd().slice(0, -1) : raw),
      index: i,
      line: lineAt(source, i),
      selfClosing,
      end: k,
    });
    i = k;
  }
  return tags;
}

function parseJsxAttrs(raw: string): Map<string, JsxAttr> {
  const attrs = new Map<string, JsxAttr>();
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i] ?? "")) i += 1;
    const nameStart = i;
    while (i < raw.length && /[A-Za-z0-9_:-]/.test(raw[i] ?? "")) i += 1;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }
    while (i < raw.length && /\s/.test(raw[i] ?? "")) i += 1;
    if (raw[i] !== "=") {
      attrs.set(name, { kind: "flag" });
      continue;
    }
    i += 1;
    while (i < raw.length && /\s/.test(raw[i] ?? "")) i += 1;

    const opener = raw[i];
    if (opener === '"' || opener === "'") {
      const end = raw.indexOf(opener, i + 1);
      if (end === -1) break;
      attrs.set(name, { kind: "string", value: raw.slice(i + 1, end) });
      i = end + 1;
    } else if (opener === "{") {
      let depth = 0;
      let quote: string | null = null;
      let k = i;
      for (; k < raw.length; k += 1) {
        const ch = raw[k];
        if (quote !== null) {
          if (ch === "\\") k += 1;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      attrs.set(name, { kind: "expr", value: raw.slice(i + 1, k) });
      i = k + 1;
    } else {
      break;
    }
  }
  return attrs;
}

/** `"literal"`, `` `/playlist/${id}` `` and bare identifiers all reduce to a path shape. */
export function attrToPath(value: string): string | null {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  if (quoted) return quoted[2] ?? null;

  const template = /^`([^`]*)`$/.exec(trimmed);
  if (template) {
    return (template[1] ?? "").replace(/\$\{[^}]*\}/g, "*");
  }
  return null;
}

/** What a plain identifier in a file stands for, or undefined when it is not a literal. */
type ValueOf = (name: string) => string | undefined;

/**
 * A string literal, or the `key` of a `defineExperiment` / `defineFlag` call, so
 * `experiment={PromoBanner}` names the experiment the same way a key would.
 */
function literalOf(node: Node | undefined): string | undefined {
  const value = unwrap(node);
  if (!value) return undefined;
  if (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value)) return value.getLiteralValue();
  if (Node.isCallExpression(value)) {
    const kind = defineCallName(value);
    const options = unwrap(value.getArguments()[0]);
    if ((kind === "defineExperiment" || kind === "defineFlag") && options && Node.isObjectLiteralExpression(options)) {
      const key = options.getProperty("key");
      return key && Node.isPropertyAssignment(key) ? literalOf(key.getInitializer()) : undefined;
    }
  }
  return undefined;
}

/**
 * Resolves identifiers through the file's own variables and its named imports,
 * which the program follows across files, path aliases and re-exports.
 */
function identifierValues(file: SourceFile): ValueOf {
  const cache = new Map<string, string | undefined>();
  const lookup = (name: string): string | undefined => {
    const local = file.getDescendantsOfKind(SyntaxKind.VariableDeclaration).find((d) => d.getName() === name);
    if (local) return literalOf(local.getInitializer());
    for (const declaration of file.getImportDeclarations()) {
      for (const specifier of declaration.getNamedImports()) {
        if ((specifier.getAliasNode()?.getText() ?? specifier.getName()) !== name) continue;
        const exported = declaration
          .getModuleSpecifierSourceFile()
          ?.getExportedDeclarations()
          .get(specifier.getName())?.[0];
        return exported && Node.isVariableDeclaration(exported) ? literalOf(exported.getInitializer()) : undefined;
      }
    }
    return undefined;
  };
  return (name) => {
    if (!cache.has(name)) cache.set(name, lookup(name));
    return cache.get(name);
  };
}

/** A source string on its own, for callers without a program. */
function parseSource(relativeFile: string, source: string): SourceFile {
  const project = new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: { allowJs: true, jsx: 4 },
  });
  return project.createSourceFile(`/${path.posix.basename(relativeFile) || "file.tsx"}`, source, {
    scriptKind: ScriptKind.TSX,
    overwrite: true,
  });
}

/** Resolve an attribute to a concrete string, following constants and declarations. */
function resolveAttr(attr: JsxAttr | undefined, valueOf: ValueOf): string | undefined {
  if (attr === undefined || attr.kind === "flag") return undefined;
  if (attr.kind === "string") return attr.value;

  const literal = attrToPath(attr.value);
  if (literal !== null) return literal;
  const identifier = attr.value.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(identifier)) return valueOf(identifier);
  return undefined;
}

function innerText(source: string, tag: JsxTag): string | undefined {
  if (tag.selfClosing) return undefined;
  const closing = source.indexOf(`</${tag.tag}>`, tag.end);
  if (closing === -1) return undefined;
  const body = source.slice(tag.end + 1, closing);
  const text = body
    .replace(/\{[^}]*\}/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 0 && text.length <= 60 ? text : undefined;
}

type FileFacts = {
  edges: Array<Omit<ScreenEdge, "from" | "to"> & { href: string }>;
  triggers: ScreenTrigger[];
  /** `triggerAnchorProps` calls, the element side of anchor pairing. */
  anchorTags: AnchorTag[];
  /** Keys that are unreadable or invalid in this file, whatever screen renders it. */
  anchorIssues: AnchorWarning[];
};

/** A string literal, or an identifier naming a constant. */
function resolveExpr(expr: string, valueOf: ValueOf): string | undefined {
  const trimmed = expr.trim();
  const quoted = /^(["'`])((?:[^"'`\\$]|\\.)*)\1$/.exec(trimmed);
  if (quoted) return quoted[2];
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) return valueOf(trimmed);
  return undefined;
}

/** Splits call arguments on top-level commas. */
function splitArgs(raw: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote !== null) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  const last = raw.slice(start);
  if (last.trim() !== "") args.push(last);
  return args;
}

/**
 * An object literal's properties, name to expression. A shorthand `anchor`
 * maps to the identifier `anchor`; spreads and computed keys are left out.
 */
function objectProps(body: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const part of splitArgs(body)) {
    const code = part
      .replace(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/, "")
      .trimEnd()
      .replace(/\s*\/\/[^\n"'`]*$/, "");
    const prop = /^([A-Za-z_$][\w$]*)\s*(?::([\s\S]*))?$/.exec(code);
    if (prop?.[1] !== undefined) props.set(prop[1], prop[2] ?? prop[1]);
  }
  return props;
}

/**
 * `metric` marks an event-emitting element: a JSX tag with both `metric` and `href` is a routing
 * edge and its trigger. Constants resolve across imports only when given a program's source file.
 */
export function extractFileFacts(relativeFile: string, input: string | SourceFile): FileFacts {
  const file = typeof input === "string" ? parseSource(relativeFile, input) : input;
  const source = file.getFullText();
  const valueOf = identifierValues(file);
  const variantMatch = VARIANT_FILE_PATTERN.exec(path.posix.basename(relativeFile));
  const variant = (variantMatch?.[2] as VariantLetter | undefined) ?? undefined;

  const edges: FileFacts["edges"] = [];
  const triggers: ScreenTrigger[] = [];
  const anchorTags: AnchorTag[] = [];
  const anchorIssues: AnchorWarning[] = [];

  /** The SDK ignores an invalid key, so the scan does too, after saying so. */
  const readKey = (
    raw: string | undefined,
    given: boolean,
    line: number,
    what: string
  ): string | undefined => {
    if (!given) return undefined;
    if (raw === undefined) {
      anchorIssues.push(notLiteralWarning(relativeFile, line, what));
      return undefined;
    }
    if (!isValidTriggerAnchorKey(raw)) {
      anchorIssues.push(invalidKeyWarning(relativeFile, line, raw));
      return undefined;
    }
    return raw;
  };

  for (const tag of scanJsxTags(source)) {
    const experimentKey = (resolveAttr(tag.attrs.get("experimentKey"), valueOf) ?? resolveAttr(tag.attrs.get("experiment"), valueOf));

    const metric = resolveAttr(tag.attrs.get("metric"), valueOf);

    const href = resolveAttr(tag.attrs.get("href"), valueOf);
    const usableHref = href !== undefined && href.startsWith("/") ? href : null;

    if (usableHref !== null) {
      edges.push({
        href: usableHref,
        kind: "link",
        sourceFile: relativeFile,
        line: tag.line,
        ...(metric === undefined ? {} : { trigger: metric }),
        ...(experimentKey === undefined ? {} : { experimentKey }),
        ...(variant === undefined ? {} : { variant }),
      });
    }

    if (metric !== undefined && experimentKey !== undefined) {
      const text =
        resolveAttr(tag.attrs.get("label"), valueOf) ?? innerText(source, tag);
      const testId = resolveAttr(tag.attrs.get("testID"), valueOf);
      const anchor = readKey(
        resolveAttr(tag.attrs.get("anchor"), valueOf),
        tag.attrs.has("anchor"),
        tag.line,
        "anchor attribute"
      );
      triggers.push({
        id:
          anchor === undefined
            ? `${experimentKey}:${metric}:${relativeFile}:${tag.line}`
            : `${experimentKey}:${metric}:${anchor}:${relativeFile}:${tag.line}`,
        metric,
        type: "outcome",
        emission: "interaction",
        label: metric,
        experimentKey,
        sourceFile: relativeFile,
        line: tag.line,
        ...(text === undefined ? {} : { text }),
        ...(testId === undefined ? {} : { testId }),
        ...(anchor === undefined ? {} : { anchor }),
        ...(variant === undefined ? {} : { variant }),
      });
    }
  }

  const imperative = /router\s*\.\s*(push|replace|navigate)\s*\(\s*(["'`])((?:[^"'`\\]|\\.)*)\2/g;
  let match: RegExpExecArray | null;
  while ((match = imperative.exec(source)) !== null) {
    const raw = match[3];
    if (raw === undefined) continue;
    const href = raw.replace(/\$\{[^}]*\}/g, "*");
    if (!href.startsWith("/")) continue;
    edges.push({
      href,
      kind: "imperative",
      sourceFile: relativeFile,
      line: lineAt(source, match.index),
      ...(variant === undefined ? {} : { variant }),
    });
  }

  let fileIdentifiers: Identifier[] | undefined;
  const identifiers = (): Identifier[] => (fileIdentifiers ??= file.getDescendantsOfKind(SyntaxKind.Identifier));

  const outcomeCall = /logOutcome\s*\(\s*\{([^}]*)\}?/g;
  while ((match = outcomeCall.exec(source)) !== null) {
    const props = objectProps(match[1] ?? "");
    const line = lineAt(source, match.index);
    const metricExpr = props.get("metric");
    const anchorExpr = props.get("anchor");
    const metric = metricExpr === undefined ? undefined : resolveExpr(metricExpr, valueOf);
    if (metric === undefined) {
      if (anchorExpr !== undefined) {
        anchorIssues.push(notLiteralWarning(relativeFile, line, "logOutcome metric"));
      }
      continue;
    }
    const anchor = readKey(
      anchorExpr === undefined ? undefined : resolveExpr(anchorExpr, valueOf),
      anchorExpr !== undefined,
      line,
      "logOutcome anchor"
    );
    const firing = firingOf(file.getDescendantAtPos(match.index) ?? file, identifiers);
    triggers.push({
      id:
        anchor === undefined
          ? `outcome:${metric}:${relativeFile}:${line}`
          : `outcome:${metric}:${anchor}:${relativeFile}:${line}`,
      metric,
      type: "outcome",
      emission: firing.emission,
      label: metric,
      sourceFile: relativeFile,
      line,
      ...(firing.emission === "interaction" ? elementFacts(firing.element, valueOf) : {}),
      ...(anchor === undefined ? {} : { anchor }),
      ...(variant === undefined ? {} : { variant }),
    });
  }

  const anchorCall = /triggerAnchorProps\s*\(([^)]*)\)/g;
  while ((match = anchorCall.exec(source)) !== null) {
    const line = lineAt(source, match.index);
    const [metricArg, keyArg] = splitArgs(match[1] ?? "");
    if (metricArg === undefined) continue;
    const metric = resolveExpr(metricArg, valueOf);
    if (metric === undefined) {
      if (keyArg !== undefined) {
        anchorIssues.push(notLiteralWarning(relativeFile, line, "triggerAnchorProps metric"));
      }
      continue;
    }
    const key = readKey(
      keyArg === undefined ? undefined : resolveExpr(keyArg, valueOf),
      keyArg !== undefined,
      line,
      "triggerAnchorProps key"
    );
    anchorTags.push({
      metric,
      sourceFile: relativeFile,
      line,
      ...(key === undefined ? {} : { key }),
      ...(variant === undefined ? {} : { variant }),
    });
  }

  return { edges, triggers, anchorTags, anchorIssues };
}

type JsxOpening = JsxOpeningElement | JsxSelfClosingElement;

/** What fires a call: the element whose `on*` handler reaches it, an effect, or neither. */
type Firing =
  | { emission: "interaction"; element: JsxOpening }
  | { emission: "automatic" }
  | { emission: "unknown" };

const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect", "useFocusEffect"]);
const EVENT_ATTRIBUTE = /^on[A-Z]/;
/** How many named functions the scan follows from a call to the handler that reaches it. */
const HANDLER_DEPTH = 4;

/** `useEffect` and `React.useEffect` both name `useEffect`. */
function calleeName(call: CallExpression): string | undefined {
  const callee = call.getExpression();
  if (Node.isIdentifier(callee)) return callee.getText();
  if (Node.isPropertyAccessExpression(callee)) return callee.getName();
  return undefined;
}

/** The name a function is reachable by, when `child` is the function or the value it is declared with. */
function declaredName(node: Node, child: Node): Identifier | undefined {
  if (Node.isFunctionDeclaration(node) || Node.isMethodDeclaration(node)) {
    const name = node.getNameNode();
    return name && Node.isIdentifier(name) ? name : undefined;
  }
  if (Node.isVariableDeclaration(node) || Node.isPropertyDeclaration(node) || Node.isPropertyAssignment(node)) {
    const name = node.getNameNode();
    return node.getInitializer() === child && Node.isIdentifier(name) ? name : undefined;
  }
  return undefined;
}

/**
 * Walks out from `node` to the first `on*` JSX attribute or effect hook that contains it, following a
 * named function to the places that use it. A non-event attribute stops the walk.
 */
function firingOf(node: Node, identifiers: () => Identifier[], depth = 0): Firing {
  let child = node;
  for (const ancestor of node.getAncestors()) {
    if (Node.isJsxAttribute(ancestor)) {
      const element = ancestor.getParent().getParent();
      const opening = Node.isJsxOpeningElement(element) || Node.isJsxSelfClosingElement(element);
      return opening && EVENT_ATTRIBUTE.test(ancestor.getNameNode().getText())
        ? { emission: "interaction", element }
        : { emission: "unknown" };
    }
    if (Node.isCallExpression(ancestor) && EFFECT_HOOKS.has(calleeName(ancestor) ?? "")) {
      if (ancestor.getArguments().includes(child)) return { emission: "automatic" };
    }
    const name = depth < HANDLER_DEPTH ? declaredName(ancestor, child) : undefined;
    if (name !== undefined) {
      const uses = identifiers()
        .filter((id) => id !== name && id.getText() === name.getText())
        .filter((id) => !(id.getPos() >= ancestor.getPos() && id.getEnd() <= ancestor.getEnd()))
        .map((id) => firingOf(id, identifiers, depth + 1));
      const decided = uses.find((use) => use.emission === "interaction") ?? uses.find((use) => use.emission === "automatic");
      if (decided) return decided;
    }
    child = ancestor;
  }
  return { emission: "unknown" };
}

/** A JSX attribute's value as a string, following constants. */
function jsxAttrValue(element: JsxOpening, name: string, valueOf: ValueOf): string | undefined {
  const attr = element.getAttribute(name);
  if (!attr || !Node.isJsxAttribute(attr)) return undefined;
  const initializer = attr.getInitializer();
  if (initializer && Node.isStringLiteral(initializer)) return initializer.getLiteralValue();
  const expression = initializer && Node.isJsxExpression(initializer) ? initializer.getExpression() : undefined;
  if (expression && Node.isIdentifier(expression)) return valueOf(expression.getText());
  return literalOf(expression);
}

/** What capture can find an element by: its `testID`, its label or title, or its own text. */
function elementFacts(element: JsxOpening, valueOf: ValueOf): { text?: string; testId?: string } {
  const owner = Node.isJsxOpeningElement(element) ? element.getParent() : undefined;
  const inner = owner
    ?.getDescendantsOfKind(SyntaxKind.JsxText)
    .map((text) => text.getText())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const text =
    jsxAttrValue(element, "label", valueOf) ??
    jsxAttrValue(element, "accessibilityLabel", valueOf) ??
    jsxAttrValue(element, "title", valueOf) ??
    (inner && inner.length <= 60 ? inner : undefined);
  const testId = jsxAttrValue(element, "testID", valueOf);
  return { ...(text === undefined ? {} : { text }), ...(testId === undefined ? {} : { testId }) };
}

/** A path with symlinks resolved, so files from the program and from disk compare equal. */
export function canonicalPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.normalize(file);
  }
}

/** Detour Experiments itself renders no screen of the app, wherever the app resolves it from. */
function isSdkImport(specifier: string | undefined): boolean {
  return specifier === PACKAGE_NAME || Boolean(specifier?.startsWith(`${PACKAGE_NAME}/`));
}

/**
 * What a file imports and re-exports, as the program resolves it. `import type` renders nothing, and
 * neither does a file suffixed for a platform other than `platform`.
 */
function importsOf(file: SourceFile, platform?: Platform): SourceFile[] {
  const targets: SourceFile[] = [];
  for (const declaration of [...file.getImportDeclarations(), ...file.getExportDeclarations()]) {
    if (declaration.isTypeOnly() || isSdkImport(declaration.getModuleSpecifierValue())) continue;
    const target = declaration.getModuleSpecifierSourceFile();
    if (target) targets.push(target);
  }
  return targets.filter(
    (target) =>
      !target.isDeclarationFile() &&
      !target.getFilePath().includes("/node_modules/") &&
      (platform === undefined || platformRank(target.getFilePath(), platform) !== null)
  );
}

/**
 * Every file a route pulls in, keyed by canonical path, through the program's import graph, which
 * resolves path aliases and workspace packages as the app's compiler does.
 */
function reachableFiles(
  project: Project,
  entry: string,
  platform?: Platform,
  maxDepth = IMPORT_DEPTH
): Map<string, SourceFile> {
  const first = project.getSourceFile(entry) ?? project.addSourceFileAtPathIfExists(entry);
  const seen = new Map<string, SourceFile>();
  if (!first) return seen;
  seen.set(canonicalPath(first.getFilePath()), first);
  let frontier = [first];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: SourceFile[] = [];
    for (const file of frontier) {
      for (const target of importsOf(file, platform)) {
        const key = canonicalPath(target.getFilePath());
        if (seen.has(key)) continue;
        seen.set(key, target);
        next.push(target);
      }
    }
    frontier = next;
  }
  return seen;
}

/**
 * Flags on a screen are listed so capture can pin them: unpinned, a flag shows the device's bucket.
 * A flag gets no automatic exposure trigger. A plan of the whole App holds every route and trigger.
 */
export function buildScreenPlan(options: {
  /** The config's program. */
  project: Project;
  /** Paths in the plan are relative to it: the config's directory. */
  root: string;
  appDir: string | null;
  experiments: PlanExperiment[];
  target: CaptureTarget;
  /** Every flag call site in the app, so co-located flags can be pinned. */
  flagSites?: FlagSite[];
  hops?: number;
  /** The platform captured on: routes and files of another platform stay out of the plan. */
  platform?: Platform;
}): ScreenPlan {
  const { project, appDir, experiments, target, flagSites = [], hops = 1, platform } = options;
  const experimentKey = target.key;
  const root = canonicalPath(options.root);
  const abs = (relative: string): string => canonicalPath(path.resolve(root, relative));
  const rel = (file: string): string => toPosix(path.relative(root, file));
  const routes = enumerateRoutes(appDir ? canonicalPath(appDir) : null, root, platform);
  const routeIds = routes.map((route) => route.route);

  const reachablePerRoute = new Map<RouteId, Map<string, SourceFile>>();
  for (const route of routes) {
    reachablePerRoute.set(route.route, reachableFiles(project, abs(route.sourceFile), platform));
  }

  const factsCache = new Map<string, FileFacts>();
  const factsOf = (file: string, source: SourceFile): FileFacts => {
    let facts = factsCache.get(file);
    if (!facts) {
      facts = extractFileFacts(rel(file), source);
      factsCache.set(file, facts);
    }
    return facts;
  };

  const focusFiles: Set<string> =
    target.kind === "experiment"
      ? new Set(target.experiment.files.map(abs))
      : target.kind === "flag"
        ? new Set(target.sites.map((site) => abs(site.file)))
        : new Set();
  const variantFiles = new Map<string, PlanExperiment>();
  for (const item of experiments) {
    for (const file of Object.values(item.paths)) variantFiles.set(abs(file), item);
  }

  const focusRoutes = new Set<RouteId>();
  for (const [route, files] of reachablePerRoute) {
    if ([...focusFiles].some((file) => files.has(file))) focusRoutes.add(route);
  }

  const allEdges: ScreenEdge[] = [];
  for (const route of routes) {
    const files = reachablePerRoute.get(route.route);
    if (files === undefined) continue;
    for (const [file, source] of files) {
      const variantOf = variantFiles.get(file)?.key;
      for (const edge of factsOf(file, source).edges) {
        const to = matchRoute(edge.href, routeIds);
        if (to === null || to === route.route) continue;
        allEdges.push({
          from: route.route,
          to,
          kind: edge.kind,
          ...(edge.trigger ? { trigger: edge.trigger } : {}),
          ...(edge.experimentKey ? { experimentKey: edge.experimentKey } : {}),
          ...(edge.variant ? { variant: edge.variant } : {}),
          ...(edge.variant && variantOf ? { variantOf } : {}),
          sourceFile: edge.sourceFile,
          line: edge.line,
        });
      }
    }
  }

  const included = new Set<RouteId>(target.kind === "app" ? routeIds : focusRoutes);
  let frontier = [...focusRoutes];
  for (let hop = 0; hop < hops; hop += 1) {
    const next: RouteId[] = [];
    for (const edge of allEdges) {
      if (frontier.includes(edge.from) && !included.has(edge.to)) {
        included.add(edge.to);
        next.push(edge.to);
      }
      if (frontier.includes(edge.to) && !included.has(edge.from)) {
        included.add(edge.from);
        next.push(edge.from);
      }
    }
    frontier = next;
  }

  const onFocusBoard = belongsToTarget(target, experiments);
  const anchorWarnings: AnchorWarning[] = [];
  // A file shared by several screens has the same problem on each; say it once.
  const warnOnce = (warning: AnchorWarning): void => {
    const seen = anchorWarnings.some(
      (other) =>
        other.id === warning.id &&
        other.sourceFile === warning.sourceFile &&
        other.line === warning.line
    );
    if (!seen) anchorWarnings.push(warning);
  };
  const screens: ScreenPlanScreen[] = routes
    .filter((route) => included.has(route.route))
    .map((route) => {
      const files = reachablePerRoute.get(route.route) ?? new Map<string, SourceFile>();
      const triggers: ScreenTrigger[] = [];
      const anchorTags: AnchorTag[] = [];
      const mounted = new Map<string, ScreenPlanExperiment>();

      for (const [file, source] of files) {
        const facts = factsOf(file, source);
        const variantOf = variantFiles.get(file)?.key;
        triggers.push(
          ...facts.triggers.map((trigger) =>
            trigger.variant === undefined || variantOf === undefined
              ? trigger
              : { ...trigger, variantOf }
          )
        );
        anchorTags.push(...facts.anchorTags);
        for (const issue of facts.anchorIssues) warnOnce({ ...issue, route: route.route });

        for (const site of flagSites) {
          if (abs(site.file) !== file) continue;
          const existing = mounted.get(site.flagKey);
          mounted.set(site.flagKey, {
            key: site.flagKey,
            variants: site.variants,
            kind: "flag",
            ...(site.defaultVariant !== undefined
              ? { defaultVariant: site.defaultVariant as VariantLetter }
              : existing?.defaultVariant !== undefined
                ? { defaultVariant: existing.defaultVariant }
                : {}),
          });
        }
      }

      for (const item of experiments) {
        if (item.files.some((file) => files.has(abs(file)))) {
          mounted.set(item.key, { key: item.key, variants: item.variants, kind: "experiment" });
        }
      }

      for (const item of mounted.values()) {
        const autofires =
          item.kind === "experiment"
            ? experiments.find((entry) => entry.key === item.key)?.exposure === "mount"
            : false;
        if (!autofires) continue;
        triggers.push({
          id: `exposure:${item.key}:${route.route}`,
          metric: "exposure",
          type: "exposure",
          emission: "automatic",
          label: `${item.key} exposure`,
          experimentKey: item.key,
          sourceFile: route.sourceFile,
          line: 0,
        });
      }

      const screenTriggers = dedupeTriggers(triggers);
      for (const warning of pairAnchors(route.route, screenTriggers, anchorTags)) warnOnce(warning);
      const focusTriggers = screenTriggers.filter(onFocusBoard);

      return {
        id: route.route,
        route: route.route,
        title: route.title,
        sourceFile: route.sourceFile,
        role: (target.kind === "app" ? mounted.size > 0 : focusRoutes.has(route.route)) ? "focus" : "neighbour",
        experiments: [...mounted.values()].sort((a, b) => a.key.localeCompare(b.key)),
        triggers: focusTriggers,
      };
    });

  const edges = allEdges.filter((edge) => included.has(edge.from) && included.has(edge.to));

  const unresolvedParams = screens
    .map((screen) => ({ route: screen.route, params: routeParams(screen.route) }))
    .filter((entry) => entry.params.length > 0);

  return {
    experimentKey,
    targetKind: target.kind,
    screens,
    edges: dedupeEdges(edges),
    unresolvedParams,
    anchorWarnings,
  };
}

/**
 * Another experiment's exposure and metrics stay off the focus board, so they do not pad what capture
 * cannot box. A target with no declared metrics keeps every metric no other experiment declares.
 */
function belongsToTarget(target: CaptureTarget, experiments: PlanExperiment[]): (trigger: ScreenTrigger) => boolean {
  if (target.kind === "app") return () => true;
  const focusMetrics = new Set(target.kind === "experiment" ? target.experiment.metrics : []);
  const otherMetrics = new Set(experiments.filter((item) => item.key !== target.key).flatMap((item) => item.metrics));
  return (trigger) => {
    if (trigger.type === "exposure" || trigger.experimentKey !== undefined) return trigger.experimentKey === target.key;
    if (trigger.variantOf === target.key || focusMetrics.has(trigger.metric)) return true;
    return focusMetrics.size === 0 && !otherMetrics.has(trigger.metric);
  };
}

function dedupeTriggers(triggers: ScreenTrigger[]): ScreenTrigger[] {
  const byKey = new Map<string, ScreenTrigger>();
  for (const trigger of triggers) {
    const key = `${trigger.experimentKey ?? ""}|${trigger.metric}|${trigger.anchor ?? ""}|${trigger.sourceFile}|${trigger.line}`;
    if (!byKey.has(key)) byKey.set(key, trigger);
  }
  return [...byKey.values()];
}

function dedupeEdges(edges: ScreenEdge[]): ScreenEdge[] {
  const byKey = new Map<string, ScreenEdge>();
  for (const edge of edges) {
    const key = `${edge.from}|${edge.to}|${edge.trigger ?? ""}|${edge.variant ?? ""}|${edge.sourceFile}|${edge.line}`;
    if (!byKey.has(key)) byKey.set(key, edge);
  }
  return [...byKey.values()];
}
