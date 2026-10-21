import { spawnSync } from "node:child_process";
import path from "node:path";
import { Node, SyntaxKind, type Identifier, type Project, type SourceFile } from "ts-morph";
import { PACKAGE_NAME } from "../../constants";
import { CONFIG_FILENAME, readConfigFile, type ProjectConfig } from "./config";
import { openProgram } from "./program";

export type Reference = {
  /** Absolute path. */
  file: string;
  /** 1-based. */
  line: number;
  /** The whole source line, trimmed. */
  text: string;
};

export type DeclarationLocation = {
  file: string;
  exportName: string;
};

/** Where a declaration is used, answered by the TypeScript language service on the app's own program. */
export function findReferences(project: Project, declaration: DeclarationLocation): Reference[] {
  const file =
    project.getSourceFile(declaration.file) ?? project.addSourceFileAtPathIfExists(declaration.file);
  if (!file) return [];
  const nodes = file.getExportedDeclarations().get(declaration.exportName) ?? [];
  const named = nodes.find((node) => Node.isVariableDeclaration(node));
  if (!named || !Node.isVariableDeclaration(named)) return [];

  const nameNode = named.getNameNode();
  if (!Node.isIdentifier(nameNode)) return [];

  const seen = new Set<string>();
  const references: Reference[] = [];
  for (const node of nameNode.findReferencesAsNodes()) {
    const source = node.getSourceFile();
    const filePath = source.getFilePath();
    if (filePath.includes("/node_modules/")) continue;
    const line = node.getStartLineNumber();
    const id = `${filePath}:${line}`;
    if (seen.has(id)) continue;
    seen.add(id);
    references.push({
      file: filePath,
      line,
      text: source.getFullText().split(/\r?\n/)[line - 1]?.trim() ?? "",
    });
  }
  return references.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function lineOf(node: Node): Reference {
  const source = node.getSourceFile();
  const line = node.getStartLineNumber();
  return { file: source.getFilePath(), line, text: source.getFullText().split(/\r?\n/)[line - 1]?.trim() ?? "" };
}

/** The identifiers in `source` that name the same symbol as `name`, `name` itself left out. */
function usesOf(source: SourceFile, name: Identifier): Identifier[] {
  const symbol = name.getSymbol();
  if (!symbol) return [];
  return source
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .filter((id) => id !== name && id.getText() === name.getText() && id.getSymbol() === symbol);
}

function isCallee(node: Node): boolean {
  const parent = node.getParent();
  return Node.isCallExpression(parent) && parent.getExpression() === node;
}

/** A string literal, or a constant whose type is one. */
function literalValue(node: Node | undefined): string | undefined {
  const type = node?.getType();
  const value = type?.isStringLiteral() ? type.getLiteralValue() : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * What breaks once the declaration is gone, in the files that use it: uses of what its hook returned,
 * `triggerAnchorProps` for one of `metrics`, and a `PACKAGE_NAME` import used only by those and the hook.
 */
export function findDependents(project: Project, declaration: DeclarationLocation, metrics: readonly string[]): Reference[] {
  const file =
    project.getSourceFile(declaration.file) ?? project.addSourceFileAtPathIfExists(declaration.file);
  const named = file?.getExportedDeclarations().get(declaration.exportName)?.find((node) => Node.isVariableDeclaration(node));
  if (!named || !Node.isVariableDeclaration(named)) return [];
  const nameNode = named.getNameNode();
  if (!Node.isIdentifier(nameNode)) return [];

  const uses = new Map<SourceFile, Node[]>();
  for (const node of nameNode.findReferencesAsNodes()) {
    const source = node.getSourceFile();
    if (source.getFilePath().includes("/node_modules/")) continue;
    uses.set(source, [...(uses.get(source) ?? []), node]);
  }

  const dependents: Reference[] = [];
  for (const [source, nodes] of uses) {
    const removed: Node[] = [];
    for (const node of nodes) {
      const call = node.getParent();
      if (!call || !Node.isCallExpression(call) || call.getArguments()[0] !== node) continue;
      const callee = call.getExpression();
      if (!Node.isIdentifier(callee) || !["useExperiment", "useFeatureFlag"].includes(callee.getText())) continue;
      const holder = call.getParent();
      const declared = Node.isVariableDeclaration(holder) ? holder : undefined;
      removed.push(declared ?? call);
      const pattern = declared?.getNameNode();
      if (!pattern || !Node.isObjectBindingPattern(pattern)) continue;
      for (const element of pattern.getElements()) {
        const name = element.getNameNode();
        if (!Node.isIdentifier(name)) continue;
        const sites = usesOf(source, name);
        if (name.getType().getCallSignatures().length === 0 && !sites.some(isCallee)) continue;
        for (const site of sites) {
          removed.push(isCallee(site) ? site.getParentOrThrow() : site);
          dependents.push(lineOf(site));
        }
      }
    }

    for (const call of source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isIdentifier(callee) || callee.getText() !== "triggerAnchorProps") continue;
      const metric = literalValue(call.getArguments()[0]);
      if (metric === undefined || !metrics.includes(metric)) continue;
      removed.push(call);
      dependents.push(lineOf(call));
    }

    const inRemoved = (node: Node) =>
      removed.some((gone) => gone.getStart() <= node.getStart() && node.getEnd() <= gone.getEnd());
    for (const imported of source.getImportDeclarations()) {
      if (imported.getModuleSpecifierValue() !== PACKAGE_NAME) continue;
      const names = [
        imported.getDefaultImport(),
        imported.getNamespaceImport(),
        ...imported.getNamedImports().map((specifier) => specifier.getAliasNode() ?? specifier.getNameNode()),
      ].filter((name): name is Identifier => Boolean(name && Node.isIdentifier(name)));
      const sites = names.flatMap((name) => usesOf(source, name));
      if (sites.length > 0 && sites.every(inRemoved)) dependents.push(lineOf(imported));
    }
  }
  const unique = new Map(dependents.map((dependent) => [`${dependent.file}:${dependent.line}`, dependent]));
  return [...unique.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * The other `detour-experiments.config.json` files in this repo, tracked or untracked and not
 * ignored. An invalid one is skipped: its own app's commands report it.
 */
export function siblingConfigs(config: ProjectConfig): ProjectConfig[] {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: config.dir, encoding: "utf8" });
  if (top.status !== 0) return [];
  const root = top.stdout.trim();
  const listed = spawnSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      CONFIG_FILENAME,
      `:(glob)**/${CONFIG_FILENAME}`,
    ],
    { cwd: root, encoding: "utf8" }
  );
  if (listed.status !== 0) return [];
  const configs: ProjectConfig[] = [];
  for (const rel of new Set(listed.stdout.split("\0").filter(Boolean))) {
    const file = path.join(root, rel);
    if (file === config.path) continue;
    try {
      configs.push(readConfigFile(file));
    } catch {
      // An invalid sibling config is its own app's problem, reported by its own commands.
    }
  }
  return configs.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * References in this config's program and in every sibling config's program; with `metrics`, also
 * each program's {@link findDependents}.
 */
export function findReferencesEverywhere(
  config: ProjectConfig,
  project: Project,
  declaration: DeclarationLocation,
  metrics?: readonly string[]
): Reference[] {
  const all = new Map<string, Reference>();
  const add = (program: Project) => {
    const found = [...findReferences(program, declaration), ...(metrics ? findDependents(program, declaration, metrics) : [])];
    for (const reference of found) all.set(`${reference.file}:${reference.line}`, reference);
  };
  add(project);
  for (const sibling of siblingConfigs(config)) add(openProgram(sibling, { withTsconfigFiles: true }));
  return [...all.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * The calls that pass a declaration straight to a hook, such as
 * `useFeatureFlag(DarkMode)`: where the declaration takes effect on screen.
 */
export function hookCallSites(
  project: Project,
  declaration: DeclarationLocation,
  hookName: "useExperiment" | "useFeatureFlag"
): Reference[] {
  const file =
    project.getSourceFile(declaration.file) ?? project.addSourceFileAtPathIfExists(declaration.file);
  const named = file?.getExportedDeclarations().get(declaration.exportName)?.find((node) => Node.isVariableDeclaration(node));
  if (!named || !Node.isVariableDeclaration(named)) return [];
  const nameNode = named.getNameNode();
  if (!Node.isIdentifier(nameNode)) return [];

  const sites: Reference[] = [];
  for (const node of nameNode.findReferencesAsNodes()) {
    const call = node.getParent();
    if (!call || !Node.isCallExpression(call) || call.getArguments()[0] !== node) continue;
    const callee = call.getExpression();
    if (!Node.isIdentifier(callee) || callee.getText() !== hookName) continue;
    const source = node.getSourceFile();
    const line = node.getStartLineNumber();
    sites.push({
      file: source.getFilePath(),
      line,
      text: source.getFullText().split(/\r?\n/)[line - 1]?.trim() ?? "",
    });
  }
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
