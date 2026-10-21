import fs from "node:fs";
import path from "node:path";
import { Node, SyntaxKind, type Project, type SourceFile, type Type } from "ts-morph";
import { dashboardBaseUrl, type DashboardAuth } from "../../dashboardApi";
import { APP_ID_ENV, CLI_KEY_ENV, PUBLISHABLE_KEY_ENV } from "../../config";
import { PACKAGE_NAME } from "../../constants";
import { readAppEnv } from "./app-env";
import { resolveComponentExport } from "./component-exports";
import { CONFIG_FILENAME, type ProjectConfig } from "./config";
import { storedAppLabel } from "./credentials";
import { DashboardHttpError, getExperiment, getWhoAmI, type DashboardExperiment } from "./dashboard";
import { openProgram, parseFile } from "./program";
import { componentBase, experimentFileErrors, variantFilesOf, type VariantFile } from "./experiment-file";
import { findReferences } from "./references";
import {
  declarationCalls,
  packageRootOf,
  readRegistry,
  resolveDefinition,
  type RegistryEntry,
} from "./registry";
import { resolveCliCommand } from "./resolve-cli";
import { setupSnippet } from "./setup";
import { toPosix } from "./screen-graph";

/**
 * `detour-experiments doctor`: deterministic checks of what Detour Experiments can verify, each
 * with the fix to make. It reports; it never edits.
 */

type DoctorCheckLevel = "error" | "warn" | "info";

export type DoctorCheck = {
  id: string;
  level: DoctorCheckLevel;
  experimentKey?: string;
  file?: string;
  line?: number;
  message: string;
  fix?: string;
};

export type DoctorReport = {
  ok: boolean;
  checks: DoctorCheck[];
};

type ProviderElement = { file: SourceFile; node: Node; line: number };

/** Every `<DetourExperimentsProvider>` in the program's own files. */
function providerElements(project: Project): ProviderElement[] {
  const found: ProviderElement[] = [];
  for (const file of project.getSourceFiles()) {
    if (file.getFilePath().includes("/node_modules/") || file.isDeclarationFile()) continue;
    for (const kind of [SyntaxKind.JsxOpeningElement, SyntaxKind.JsxSelfClosingElement] as const) {
      for (const element of file.getDescendantsOfKind(kind)) {
        if (element.getTagNameNode().getText() !== "DetourExperimentsProvider") continue;
        found.push({ file, node: element, line: element.getStartLineNumber() });
      }
    }
  }
  return found;
}

function attributeInitializer(element: Node, name: string): Node | undefined {
  if (!Node.isJsxOpeningElement(element) && !Node.isJsxSelfClosingElement(element)) return undefined;
  const attribute = element.getAttribute(name);
  if (!attribute || !Node.isJsxAttribute(attribute)) return undefined;
  const initializer = attribute.getInitializer();
  if (initializer && Node.isJsxExpression(initializer)) return initializer.getExpression();
  return initializer;
}

function checkProvider(config: ProjectConfig, project: Project): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const rel = (file: SourceFile) => toPosix(path.relative(config.dir, file.getFilePath()));
  const registryFile = project.getSourceFile(config.registryPath);
  const registryExport = registryFile?.getExportAssignment((e) => !e.isExportEquals());
  const registryCall = registryExport ? resolveDefinition(registryExport.getExpression())?.call : undefined;

  const providers = providerElements(project);
  const receiving = providers.filter((provider) => {
    const value = attributeInitializer(provider.node, "registry");
    return Boolean(value && registryCall && resolveDefinition(value)?.call === registryCall);
  });
  if (receiving.length === 0) {
    checks.push({
      id: "provider",
      level: "error",
      message:
        providers.length === 0
          ? `No <DetourExperimentsProvider> in the files ${path.basename(config.tsconfigPath)} compiles, so no hook can resolve.`
          : `<DetourExperimentsProvider> (${providers.map((p) => `${rel(p.file)}:${p.line}`).join(", ")}) does not receive the registry from ${toPosix(path.relative(config.dir, config.registryPath))}.`,
      fix: `Wrap the app root:\n${setupSnippet("app-root")}`,
    });
  }

  for (const provider of receiving) {
    const spreads = Node.isJsxOpeningElement(provider.node) || Node.isJsxSelfClosingElement(provider.node)
      ? provider.node.getAttributes().some((attribute) => Node.isJsxSpreadAttribute(attribute))
      : false;
    if (spreads || attributeInitializer(provider.node, "detourConfig")) continue;
    const renamed = Boolean(attributeInitializer(provider.node, "config"));
    checks.push({
      id: "provider-config",
      level: "error",
      file: rel(provider.file),
      line: provider.line,
      message:
        `<DetourExperimentsProvider> gets ${renamed ? "`config`, which is now `detourConfig`" : "no `detourConfig`"}, so the app has no App ID and no Publishable Key: remote config and events go out unauthenticated.`,
      fix: renamed
        ? "Rename the prop: `detourConfig={config}`."
        : `Pass \`detourConfig={{ apiKey, appID }}\`, the object DetourProvider takes as \`config\`. In an Expo app:\nconst detourConfig = { apiKey: process.env.${PUBLISHABLE_KEY_ENV}, appID: process.env.${APP_ID_ENV} };`,
    });
  }

  return checks;
}

function calleeName(call: Node): string | null {
  if (!Node.isCallExpression(call)) return null;
  const callee = call.getExpression();
  if (Node.isIdentifier(callee)) return callee.getText();
  if (Node.isPropertyAccessExpression(callee)) return callee.getName();
  return null;
}

/** The metric literals a file passes to `logOutcome({ metric })`. */
export function loggedMetrics(file: SourceFile): Set<string> {
  const metrics = new Set<string>();
  for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (calleeName(call) !== "logOutcome") continue;
    const options = call.getArguments()[0];
    if (!options || !Node.isObjectLiteralExpression(options)) continue;
    const metric = options.getProperty("metric");
    if (!metric || !Node.isPropertyAssignment(metric)) continue;
    const value = metric.getInitializer();
    if (value && (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value))) {
      metrics.add(value.getLiteralValue());
    }
  }
  return metrics;
}

export function callsLogExposure(file: SourceFile): boolean {
  return file.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => calleeName(call) === "logExposure");
}

/** Every file of every declared letter, A's neutral file first. */
function declaredVariantFiles(entry: RegistryEntry, base: string): VariantFile[] {
  const onDisk = variantFilesOf(base);
  return entry.variants.flatMap((letter) => onDisk.get(letter) ?? []);
}

/** How a check names one variant file: the letter, and the platform for a platform file. */
function variantLabel(variant: VariantFile): string {
  return variant.platform ? `Variant ${variant.letter} (${variant.platform})` : `Variant ${variant.letter}`;
}

function checkVariantSymmetry(config: ProjectConfig, entry: RegistryEntry): DoctorCheck[] {
  const base = componentBase(entry);
  if (!base) return [];
  const checks: DoctorCheck[] = [];
  const rel = (file: string) => toPosix(path.relative(config.dir, file));
  const parsed = declaredVariantFiles(entry, base).map((variant) => ({ ...variant, source: parseFile(variant.file) }));

  const metrics = parsed.map((v) => ({ ...v, metrics: loggedMetrics(v.source) }));
  const all = new Set(metrics.flatMap((v) => [...v.metrics]));
  for (const metric of [...all].sort()) {
    const missing = metrics.filter((v) => !v.metrics.has(metric));
    if (missing.length === 0) continue;
    const logging = [...new Set(metrics.filter((v) => v.metrics.has(metric)).map((v) => v.letter))];
    for (const variant of missing) {
      checks.push({
        id: "metric-symmetry",
        level: "warn",
        experimentKey: entry.key,
        file: rel(variant.file),
        message: `${variantLabel(variant)} never logs "${metric}", which ${logging.join(", ")} log${logging.length === 1 ? "s" : ""}. The variants are compared on it, so a variant that cannot log it looks like it never converts.`,
        fix: `Log it in ${rel(variant.file)} too: logOutcome({ metric: "${metric}" })`,
      });
    }
  }

  if (entry.exposure === "manual") {
    const exposing = parsed.filter((v) => callsLogExposure(v.source));
    if (exposing.length < parsed.length) {
      for (const variant of parsed.filter((v) => !exposing.includes(v))) {
        checks.push({
          id: "exposure-symmetry",
          level: "warn",
          experimentKey: entry.key,
          file: rel(variant.file),
          message:
            exposing.length === 0
              ? `"${entry.key}" declares manual exposure, but no variant calls logExposure(), so no exposure is ever recorded.`
              : `${variantLabel(variant)} never calls logExposure(), which ${[...new Set(exposing.map((v) => v.letter))].join(", ")} do. Its users are never counted.`,
          fix: `Call logExposure() in ${rel(variant.file)} where the variant becomes visible.`,
        });
      }
    }
  }
  return checks;
}

/** Code inside these runs when called, not when the module loads. */
const DEFERRED_KINDS = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.Constructor,
]);

/** Type positions are erased and instance properties run at construction, so neither runs at load. */
function runsAtLoad(identifier: Node): boolean {
  for (const ancestor of identifier.getAncestors()) {
    if (DEFERRED_KINDS.has(ancestor.getKind())) return false;
    if (Node.isTypeNode(ancestor) || Node.isTypeAliasDeclaration(ancestor) || Node.isInterfaceDeclaration(ancestor)) {
      return false;
    }
    if (Node.isPropertyDeclaration(ancestor) && !ancestor.isStatic()) return false;
  }
  return true;
}

/** Whether an identifier is a use of a binding, rather than a property or key that shares its name. */
function isReference(identifier: Node): boolean {
  const parent = identifier.getParent();
  if (!parent) return false;
  if (Node.isPropertyAccessExpression(parent)) return parent.getExpression() === identifier;
  if (Node.isPropertyAssignment(parent)) return parent.getInitializer() === identifier;
  return true;
}

/**
 * A variant and its experiment file import each other, so a declaration read at module top level
 * is `undefined` when the experiment file loads first. Only direct imports are followed.
 */
function checkDeclarationReadAtRender(config: ProjectConfig, entry: RegistryEntry): DoctorCheck[] {
  const base = componentBase(entry);
  if (!base) return [];
  const checks: DoctorCheck[] = [];
  const rel = (file: string) => toPosix(path.relative(config.dir, file));

  for (const variant of [...variantFilesOf(base).values()].flat()) {
    const { file } = variant;
    const source = parseFile(file);
    const imported = new Set<string>();
    const namespaces = new Set<string>();
    for (const declaration of source.getImportDeclarations()) {
      if (declaration.isTypeOnly()) continue;
      const specifier = declaration.getModuleSpecifierValue().replace(/\.(tsx|jsx|ts|js)$/, "");
      if (!specifier.startsWith(".") || path.resolve(path.dirname(file), specifier) !== base) continue;
      for (const named of declaration.getNamedImports()) {
        if (named.isTypeOnly() || named.getName() !== entry.exportName) continue;
        imported.add(named.getAliasNode()?.getText() ?? named.getName());
      }
      const defaultImport = declaration.getDefaultImport();
      if (defaultImport && entry.exportName === "default") imported.add(defaultImport.getText());
      const namespace = declaration.getNamespaceImport();
      if (namespace) namespaces.add(namespace.getText());
    }
    if (imported.size === 0 && namespaces.size === 0) continue;

    for (const identifier of source.getDescendantsOfKind(SyntaxKind.Identifier)) {
      const name = identifier.getText();
      if (identifier.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)) continue;
      if (!isReference(identifier) || !runsAtLoad(identifier)) continue;
      const parent = identifier.getParent();
      const readsDeclaration =
        imported.has(name) ||
        (namespaces.has(name) &&
          Node.isPropertyAccessExpression(parent) &&
          parent.getName() === entry.exportName);
      if (!readsDeclaration) continue;
      const read = imported.has(name) ? name : `${name}.${entry.exportName}`;
      checks.push({
        id: "declaration-read-at-load",
        level: "error",
        experimentKey: entry.key,
        file: rel(file),
        line: identifier.getStartLineNumber(),
        message: `${variantLabel(variant)} reads "${read}" at module top level. ${rel(file)} and ${rel(entry.file)} import each other, so it is still undefined there when the experiment file loads first.`,
        fix: `Read it inside the component, e.g. useExperiment(${read}) while rendering.`,
      });
    }
  }
  return checks;
}

/** A component's props type: `null` for none, `undefined` when it cannot be read as a function component. */
function componentPropsOf(project: Project, file: string, componentName: string): Type | null | undefined {
  const source = project.getSourceFile(file) ?? project.addSourceFileAtPathIfExists(file);
  if (!source) return undefined;
  const resolution = resolveComponentExport(source.getFullText(), componentName, path.basename(file));
  if (!resolution.ok) return undefined;
  const exported = resolution.isDefault
    ? source.getDefaultExportSymbol()
    : source.getExportSymbols().find((symbol) => symbol.getName() === resolution.exportName);
  const symbol = exported?.isAlias() ? exported.getAliasedSymbol() : exported;
  const signature = symbol?.getTypeAtLocation(source).getCallSignatures()[0];
  if (!signature) return undefined;
  const parameter = signature.getParameters()[0];
  return parameter ? parameter.getTypeAtLocation(source) : null;
}

/**
 * The experiment file hands every arm variant A's props. Its own type check holds only while it
 * is typed as scaffolded, so every variant file is checked directly.
 */
function checkVariantProps(config: ProjectConfig, project: Project, entry: RegistryEntry): DoctorCheck[] {
  const base = componentBase(entry);
  if (!base) return [];
  const componentName = path.basename(base);
  const rel = (file: string) => toPosix(path.relative(config.dir, file));
  const [a, ...others] = declaredVariantFiles(entry, base);
  if (!a || a.letter !== "A" || path.extname(a.file) !== ".tsx") return [];
  const fileA = a.file;
  const propsA = componentPropsOf(project, fileA, componentName);
  if (propsA === undefined) return [];

  const checks: DoctorCheck[] = [];
  for (const variant of others) {
    const { file } = variant;
    const props = componentPropsOf(project, file, componentName);
    if (props === undefined || props === null) continue;
    const accepts =
      propsA === null
        ? props.getProperties().every((property) => property.isOptional())
        : project.getTypeChecker().isTypeAssignableTo(propsA, props);
    if (accepts) continue;
    checks.push({
      id: "variant-props",
      level: "error",
      experimentKey: entry.key,
      file: rel(file),
      message: `${variantLabel(variant)} cannot take Variant A's props: ${rel(file)} expects ${props.getText(undefined)} but ${rel(fileA)} takes ${propsA === null ? "none" : propsA.getText(undefined)}. Every variant is rendered with the props the component's callers pass.`,
      fix: `Give ${rel(file)} the same props as ${rel(fileA)}, or make the extra ones optional.`,
    });
  }
  return checks;
}

/**
 * A declaration nobody added to the registry: its hooks resolve nothing and no command sees it.
 * Any file the app compiles counts.
 */
function checkUnregisteredDeclarations(
  config: ProjectConfig,
  project: Project,
  entries: RegistryEntry[]
): DoctorCheck[] {
  const registered = new Set(entries.map((entry) => `${entry.file}\0${entry.exportName}`));
  const checks: DoctorCheck[] = [];
  for (const file of project.getSourceFiles()) {
    const filePath = file.getFilePath();
    if (filePath.includes("/node_modules/") || file.isDeclarationFile()) continue;
    for (const { call, kind, exportName } of declarationCalls(file)) {
      if (registered.has(`${filePath}\0${exportName}`)) continue;
      const shown = toPosix(path.relative(config.dir, filePath));
      checks.push({
        id: "unregistered-declaration",
        level: "error",
        file: shown,
        line: call.getStartLineNumber(),
        message: `${shown} declares ${kind === "defineFlag" ? "a flag" : "an experiment"} that is not in the registry ${toPosix(path.relative(config.dir, config.registryPath))}.`,
        fix: "Import its declaration into the registry and add it to defineRegistry([...]).",
      });
    }
  }
  return checks;
}

/** The package the SDK reads the app's version from, through the Expo module registry. */
const APP_VERSION_MODULE = "expo-application";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

/** Whether `name` is in a `node_modules` at or above `dir`, where a hoisted or transitive install sits. */
function isInstalledFrom(dir: string, name: string): boolean {
  let current = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(current, "node_modules", name, "package.json"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Whether a launch can know the app's version: from `expo-application`, listed by the app or only
 * installed, or from the provider's `appVersion`. Unknown, as with spread props, counts as yes.
 */
function appVersionIsKnown(config: ProjectConfig, project: Project): boolean {
  const given = providerElements(project).some(({ node }) => {
    if (!Node.isJsxOpeningElement(node) && !Node.isJsxSelfClosingElement(node)) return false;
    return Boolean(node.getAttribute("appVersion")) || node.getAttributes().some((attribute) => Node.isJsxSpreadAttribute(attribute));
  });
  if (given) return true;

  const root = packageRootOf(config.dir);
  if (!root) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Record<
      (typeof DEPENDENCY_FIELDS)[number],
      Record<string, string> | undefined
    >;
    if (DEPENDENCY_FIELDS.some((field) => pkg[field]?.[APP_VERSION_MODULE])) return true;
  } catch {
    return true;
  }
  return isInstalledFrom(root, APP_VERSION_MODULE);
}

/** Where the SDK keeps the device ID when the app passes no `detourConfig.storage`. */
const STORAGE_MODULE = "@react-native-async-storage/async-storage";

/** Whether `detourConfig`, inline or through its variable, names `storage`. Null when it cannot tell. */
function configGivesStorage(value: Node | undefined): boolean | null {
  if (!value) return false;
  let object: Node | undefined = value;
  if (Node.isIdentifier(value)) {
    const declaration = value.getSymbol()?.getValueDeclaration();
    object = declaration && Node.isVariableDeclaration(declaration) ? declaration.getInitializer() : undefined;
  }
  if (!object || !Node.isObjectLiteralExpression(object)) return null;
  if (object.getProperties().some((property) => Node.isSpreadAssignment(property))) return null;
  return object.getProperty("storage") !== undefined;
}

/**
 * Without a persistent storage the SDK makes a new device ID on every cold start, so a device can get
 * another variant each launch. Unknown, as with a spread or a computed config, counts as given.
 */
function checkStorage(config: ProjectConfig, project: Project): DoctorCheck[] {
  const providers = providerElements(project);
  if (providers.length === 0) return [];
  const given = providers.some(({ node }) => {
    if (!Node.isJsxOpeningElement(node) && !Node.isJsxSelfClosingElement(node)) return true;
    if (node.getAttributes().some((attribute) => Node.isJsxSpreadAttribute(attribute))) return true;
    return configGivesStorage(attributeInitializer(node, "detourConfig")) !== false;
  });
  if (given) return [];

  const root = packageRootOf(config.dir);
  if (!root) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Record<
      (typeof DEPENDENCY_FIELDS)[number],
      Record<string, string> | undefined
    >;
    if (DEPENDENCY_FIELDS.some((field) => pkg[field]?.[STORAGE_MODULE])) return [];
  } catch {
    return [];
  }
  if (isInstalledFrom(root, STORAGE_MODULE)) return [];
  return [
    {
      id: "storage",
      level: "warn",
      file: toPosix(path.relative(config.dir, path.join(root, "package.json"))),
      message: `The app does not list ${STORAGE_MODULE} and passes no detourConfig.storage, so the SDK keeps the device ID in memory: a device gets a new ID, and can get another variant, on every cold start.`,
      fix: `Install ${STORAGE_MODULE}, or pass a storage with getItem and setItem as detourConfig.storage.`,
    },
  ];
}

function checkSdkDependency(config: ProjectConfig, entries: RegistryEntry[]): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const packages = new Set(entries.map((entry) => packageRootOf(path.dirname(entry.file))).filter((p): p is string => Boolean(p)));
  for (const root of [...packages].sort()) {
    const manifest = path.join(root, "package.json");
    let pkg: { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse(fs.readFileSync(manifest, "utf8")) as typeof pkg;
    } catch {
      // Unreadable: reported below as missing.
    }
    if (pkg.dependencies?.[PACKAGE_NAME] || pkg.peerDependencies?.[PACKAGE_NAME]) continue;
    checks.push({
      id: "sdk-dependency",
      level: "warn",
      file: toPosix(path.relative(config.dir, manifest)),
      message: `${toPosix(path.relative(config.dir, manifest))} declares experiments or flags but does not list ${PACKAGE_NAME} as a dependency or peer dependency.`,
      fix: `Add "${PACKAGE_NAME}" to its dependencies (an app) or peerDependencies (a shared package).`,
    });
  }
  return checks;
}

/** What `new experiment --component` records as `paths`: each variant's file and the experiment file. */
function currentPaths(config: ProjectConfig, entry: RegistryEntry): Record<string, string> {
  const base = componentBase(entry);
  if (!base) return {};
  const rel = (file: string) => toPosix(path.relative(config.dir, file));
  const paths: Record<string, string> = {};
  for (const [letter, files] of [...variantFilesOf(base)].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.variants.includes(letter) && files[0]) paths[letter] = rel(files[0].file);
  }
  return { ...paths, entry: rel(entry.file) };
}

/**
 * An audience condition on an attribute the device lacks fails for everyone. A completed
 * record's Winner goes to everyone regardless.
 */
async function checkDashboard(
  config: ProjectConfig,
  project: Project,
  entries: RegistryEntry[],
  auth: DashboardAuth,
  registryFiles: string[]
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const rel = (file: string) => toPosix(path.relative(config.dir, file));
  const cli = resolveCliCommand(config.dir);
  let appVersionKnown: boolean | undefined;

  for (const entry of entries) {
    let remote: DashboardExperiment;
    try {
      remote = await getExperiment(entry.key, auth);
    } catch (error) {
      checks.push(
        error instanceof DashboardHttpError && error.status === 404
          ? {
              id: "dashboard-record",
              level: "error",
              experimentKey: entry.key,
              message: `"${entry.key}" is declared but does not exist on the dashboard.`,
              fix: "Create it on the dashboard; the create_experiment MCP tool does this without touching code.",
            }
          : {
              id: "dashboard-record",
              level: "info",
              experimentKey: entry.key,
              message: `Dashboard check skipped (${error instanceof Error ? error.message : String(error)}).`,
            }
      );
      continue;
    }

    if (entry.kind === "experiment") {
      const remoteMetrics = remote.metricsConfig?.length
        ? remote.metricsConfig.map((m) => m.name)
        : remote.metric
          ? [remote.metric]
          : [];
      const local = [...entry.metrics].sort();
      const dashboard = [...remoteMetrics].sort();
      if (local.join(",") !== dashboard.join(",")) {
        checks.push({
          id: "dashboard-metrics",
          level: "warn",
          experimentKey: entry.key,
          file: rel(entry.file),
          message: `"${entry.key}" declares metrics [${local.join(", ")}] but the dashboard models [${dashboard.join(", ")}].`,
          fix: `Make them agree: edit the declaration's metrics, or run ${cli} update ${entry.key} --metrics ...`,
        });
      }

      for (const [letter, recorded] of Object.entries(remote.paths ?? {})) {
        if (letter === "entry" || !recorded) continue;
        if (!fs.existsSync(path.resolve(config.dir, recorded))) {
          checks.push({
            id: "dashboard-paths",
            level: "warn",
            experimentKey: entry.key,
            message: `The dashboard's path for Variant ${letter} ("${recorded}") does not exist relative to ${config.path}.`,
            fix:
              "No CLI command rewrites recorded paths. Send the current ones with the MCP tool update_experiment: " +
              `{ "key": "${entry.key}", "paths": ${JSON.stringify(currentPaths(config, entry))} }`,
          });
        }
      }
    }

    if (remote.variants?.length) {
      const remoteVariants = [...remote.variants].sort();
      if (remoteVariants.join(",") !== entry.variants.join(",")) {
        checks.push({
          id: "dashboard-variants",
          level: "warn",
          experimentKey: entry.key,
          message: `Dashboard variants for "${entry.key}" ([${remoteVariants.join(", ")}]) do not match the declaration ([${entry.variants.join(", ")}]).`,
          fix: `Run: ${cli} update ${entry.key} --sync-variants`,
        });
      }
    }

    const byAppVersion =
      Array.isArray(remote.audience) && remote.audience.some((condition) => condition?.attribute === "appVersion");
    if (byAppVersion && remote.status !== "completed") {
      appVersionKnown ??= appVersionIsKnown(config, project);
      if (!appVersionKnown) {
        checks.push({
          id: "dashboard-audience",
          level: "warn",
          experimentKey: entry.key,
          message:
            `"${entry.key}" is limited to an audience by app version on the dashboard, but the app has no app version to match it against: ` +
            "it does not list expo-application or have it installed, and <DetourExperimentsProvider> gets no `appVersion`. " +
            "The condition fails on every device, so nobody takes part.",
          fix: 'Install expo-application, or pass the version to the provider: appVersion="2.3.0".',
        });
      }
    }

    if (remote.status === "completed") {
      const base = componentBase(entry);
      const own = new Set<string>([entry.file, ...registryFiles]);
      if (base) {
        for (const { file } of [...variantFilesOf(base).values()].flat()) own.add(file);
      }
      const leftovers = findReferences(project, entry).filter((reference) => !own.has(reference.file));
      checks.push({
        id: "leftover-tracking",
        level: "warn",
        experimentKey: entry.key,
        file: rel(entry.file),
        message:
          `"${entry.key}" is completed on the dashboard but still declared` +
          (leftovers.length > 0
            ? `, and used at: ${leftovers.map((r) => `${rel(r.file)}:${r.line}`).join(", ")}.`
            : "."),
        fix: `Run: ${cli} conclude ${entry.key}${remote.winner ? "" : " --winner <letter>"}`,
      });
    }
  }
  return checks;
}

/** The app's `.env*` App ID against the config's: otherwise the app and the CLI work on different Apps. */
function checkEnvAppId(config: ProjectConfig & { appId: string }): DoctorCheck[] {
  const env = readAppEnv(config.dir).appId;
  if (!env || env.value === config.appId) return [];
  const configFile = toPosix(path.relative(config.dir, config.path)) || CONFIG_FILENAME;
  return [
    {
      id: "env-app-id",
      level: "warn",
      file: env.file,
      message:
        `${env.file} sets ${APP_ID_ENV} to "${storedAppLabel(env.value)}", but ${configFile} names App ` +
        `"${storedAppLabel(config.appId)}": the app reports to one App and the CLI works on the other.`,
      fix: `Set ${APP_ID_ENV}=${config.appId} (and that App's ${PUBLISHABLE_KEY_ENV}) in ${env.file}, or change "appId" in ${configFile}.`,
    },
  ];
}

/**
 * Without `auth` the dashboard checks are skipped. Unregistered declarations are checked only against
 * a registry that was read whole. A config with no App gets no provider check: a library has no app root.
 */
export async function runDoctor(options: {
  config: ProjectConfig;
  experimentKey?: string | undefined;
  offline?: boolean | undefined;
  auth?: DashboardAuth | undefined;
}): Promise<DoctorReport> {
  const { config, experimentKey, offline = false } = options;
  const checks: DoctorCheck[] = [];
  const cli = resolveCliCommand(config.dir);

  let project: Project;
  try {
    project = openProgram(config, { withTsconfigFiles: true });
  } catch (error) {
    checks.push({
      id: "registry",
      level: "error",
      file: toPosix(path.relative(config.dir, config.tsconfigPath)),
      message: `Cannot load the program from ${config.tsconfigPath}: ${error instanceof Error ? error.message : String(error)}`,
      fix: `Point "tsconfig" in ${config.path} at the app's tsconfig.`,
    });
    return { ok: false, checks };
  }

  const registry = readRegistry(project, config);
  for (const error of registry.errors) {
    checks.push({ id: "registry", level: "error", message: error, fix: "Fix the registry or the declaration it names." });
  }
  let entries = registry.entries;
  if (experimentKey) {
    entries = entries.filter((entry) => entry.key === experimentKey);
    if (entries.length === 0) {
      checks.push({
        id: "registry",
        level: "error",
        experimentKey,
        message: `"${experimentKey}" is not in the registry ${toPosix(path.relative(config.dir, config.registryPath))}.`,
        fix: "Declare it and add it to the registry, or check the key's spelling.",
      });
    }
  }

  for (const entry of entries) {
    for (const message of experimentFileErrors(entry, (file) => toPosix(path.relative(config.dir, file)))) {
      checks.push({
        id: "experiment-file",
        level: "error",
        experimentKey: entry.key,
        file: toPosix(path.relative(config.dir, entry.file)),
        message,
        fix: "Make the experiment file and its variant files agree.",
      });
    }
    if (entry.kind === "experiment") {
      checks.push(...checkVariantProps(config, project, entry));
      checks.push(...checkDeclarationReadAtRender(config, entry));
    }
  }
  if (!experimentKey && registry.errors.length === 0) {
    checks.push(...checkUnregisteredDeclarations(config, project, registry.entries));
  }

  if (config.appId) {
    checks.push(
      ...checkProvider(config, project),
      ...checkStorage(config, project),
      ...checkEnvAppId({ ...config, appId: config.appId })
    );
  }
  for (const entry of entries) {
    if (entry.kind === "experiment") checks.push(...checkVariantSymmetry(config, entry));
  }
  checks.push(...checkSdkDependency(config, entries));

  if (!config.appId) {
    checks.push({
      id: "dashboard",
      level: "info",
      message: `${config.path} has no "appId" (an app before its login, or a library config); provider and dashboard checks skipped.`,
      fix: `For an app, run: ${cli} login`,
    });
  } else if (offline || !options.auth?.cliApiKey) {
    checks.push({
      id: "dashboard",
      level: "info",
      message: offline
        ? "Dashboard checks skipped (--offline)."
        : `Dashboard checks skipped: no CLI Key for App "${storedAppLabel(config.appId)}".`,
      ...(offline ? {} : { fix: `Run: ${cli} login` }),
    });
  } else if (!(await getWhoAmI({ ...options.auth, appId: options.auth.appId ?? config.appId })).loggedIn) {
    checks.push({
      id: "dashboard-auth",
      level: "error",
      message: `The dashboard at ${dashboardBaseUrl()} rejected the CLI Key for App "${storedAppLabel(config.appId)}", so no declaration was compared with it.`,
      fix: process.env[CLI_KEY_ENV]
        ? `Replace ${CLI_KEY_ENV}: it is set, and it overrides the key that ${cli} login stores.`
        : `Run: ${cli} login`,
    });
  } else {
    checks.push(...(await checkDashboard(config, project, entries, options.auth, registry.registryFiles)));
  }

  return { ok: !checks.some((check) => check.level === "error"), checks };
}
