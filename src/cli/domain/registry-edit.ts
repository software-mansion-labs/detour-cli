import fs from "node:fs";
import path from "node:path";
import {
  Node,
  type ArrayLiteralExpression,
  type Identifier,
  type Project,
  type SourceFile,
} from "ts-morph";
import type { ProjectConfig } from "./config";
import { defineCallName, exportNameOf, resolveDefinition } from "./registry";

export type DeclarationRef = {
  /** Absolute path of the declaration's file. */
  file: string;
  exportName: string;
  key: string;
};

/**
 * The CLI edits a registry only in the canonical shape: `export default defineRegistry([...])` on
 * an array literal. Otherwise it returns `manual` instructions.
 */
export type RegistryEdit =
  | { status: "edited"; file: string }
  | { status: "unchanged"; file: string }
  | { status: "manual"; file: string; instructions: string[] };

/** The registry's `defineRegistry([...])` list, when the file has the canonical shape. */
function canonicalList(file: SourceFile): ArrayLiteralExpression | null {
  const assignment = file.getExportAssignment((e) => !e.isExportEquals());
  const call = assignment?.getExpression();
  if (!call || !Node.isCallExpression(call) || defineCallName(call) !== "defineRegistry") return null;
  const list = call.getArguments()[0];
  return list && Node.isArrayLiteralExpression(list) ? list : null;
}

/** Whether an identifier in a registry names this declaration. */
function namesDeclaration(identifier: Node, declaration: DeclarationRef): boolean {
  const definition = resolveDefinition(identifier);
  if (!definition) return false;
  return (
    definition.call.getSourceFile().getFilePath() === declaration.file &&
    exportNameOf(definition.declaration) === declaration.exportName
  );
}

function withoutExtension(file: string): string {
  return file.replace(/\.(tsx|ts|jsx|js|mts|cts)$/, "");
}

/**
 * How `fromFile` should import `targetFile`: through a tsconfig `paths` alias that maps to it,
 * else by relative path.
 */
export function moduleSpecifierFor(project: Project, fromFile: string, targetFile: string): string {
  const options = project.getCompilerOptions();
  const base =
    (options["pathsBasePath"] as string | undefined) ??
    options.baseUrl ??
    path.dirname(String(options["configFilePath"] ?? fromFile));
  const target = withoutExtension(targetFile);
  const candidates: string[] = [];
  for (const [alias, targets] of Object.entries(options.paths ?? {})) {
    for (const pattern of targets) {
      const absolute = withoutExtension(path.resolve(base, pattern));
      const star = absolute.indexOf("*");
      if (star === -1) {
        if (absolute === target && !alias.includes("*")) candidates.push(alias);
        continue;
      }
      const prefix = absolute.slice(0, star);
      const suffix = absolute.slice(star + 1);
      if (target.startsWith(prefix) && target.endsWith(suffix) && alias.includes("*")) {
        const middle = target.slice(prefix.length, target.length - suffix.length);
        candidates.push(alias.replace("*", middle.replace(/\\/g, "/")));
      }
    }
  }
  if (candidates.length > 0) return candidates.sort((a, b) => a.length - b.length)[0]!;
  const rel = path.relative(path.dirname(fromFile), target).replace(/\\/g, "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function localNameFor(declaration: DeclarationRef): string {
  if (declaration.exportName !== "default") return declaration.exportName;
  return declaration.key.replace(/[^A-Za-z0-9_$]/g, "_");
}

function importLine(name: string, exportName: string, specifier: string): string {
  return exportName === "default"
    ? `import ${name} from "${specifier}";`
    : `import { ${name} } from "${specifier}";`;
}

function save(file: SourceFile): void {
  fs.writeFileSync(file.getFilePath(), file.getFullText(), "utf8");
}

function registryFile(project: Project, config: ProjectConfig): SourceFile | null {
  return (
    project.getSourceFile(config.registryPath) ??
    project.addSourceFileAtPathIfExists(config.registryPath) ??
    null
  );
}

export function addToRegistry(
  project: Project,
  config: ProjectConfig,
  declaration: DeclarationRef
): RegistryEdit {
  const file = registryFile(project, config);
  if (!file) {
    throw new Error(`The registry ${config.registryPath} (from ${config.path}) does not exist.`);
  }
  const registryPath = file.getFilePath();
  const name = localNameFor(declaration);
  const specifier = moduleSpecifierFor(project, registryPath, declaration.file);
  const list = canonicalList(file);
  const taken = file.getLocals().some((symbol) => symbol.getName() === name);

  if (!list || taken) {
    return {
      status: "manual",
      file: registryPath,
      instructions: [
        `In ${registryPath}:`,
        `  ${importLine(name, declaration.exportName, specifier)}`,
        `  and add ${name} to the defineRegistry([...]) list.`,
      ],
    };
  }
  if (list.getElements().some((element) => namesDeclaration(element, declaration))) {
    return { status: "unchanged", file: registryPath };
  }

  if (declaration.exportName === "default") {
    file.addImportDeclaration({ defaultImport: name, moduleSpecifier: specifier });
  } else {
    file.addImportDeclaration({ namedImports: [name], moduleSpecifier: specifier });
  }
  list.addElement(name);
  save(file);
  return { status: "edited", file: registryPath };
}

/** Removes the import of `name` when nothing else in the file uses it. */
function removeUnusedImport(file: SourceFile, name: string): void {
  const uses = file
    .getDescendants()
    .filter((node): node is Identifier => Node.isIdentifier(node) && node.getText() === name)
    .filter((node) => !node.getFirstAncestor((a) => Node.isImportDeclaration(a)));
  if (uses.length > 0) return;
  for (const importDeclaration of file.getImportDeclarations()) {
    if (importDeclaration.getDefaultImport()?.getText() === name) {
      importDeclaration.removeDefaultImport();
    }
    for (const specifier of importDeclaration.getNamedImports()) {
      if ((specifier.getAliasNode()?.getText() ?? specifier.getName()) === name) specifier.remove();
    }
    if (
      !importDeclaration.getDefaultImport() &&
      !importDeclaration.getNamespaceImport() &&
      importDeclaration.getNamedImports().length === 0
    ) {
      importDeclaration.remove();
    }
  }
}

export function removeFromRegistry(
  project: Project,
  config: ProjectConfig,
  declaration: DeclarationRef
): RegistryEdit {
  const file = registryFile(project, config);
  if (!file) return { status: "unchanged", file: config.registryPath };
  const registryPath = file.getFilePath();
  const list = canonicalList(file);

  const direct = list?.getElements().filter((element) => namesDeclaration(element, declaration)) ?? [];
  if (list && direct.length > 0) {
    const names = new Set(direct.map((element) => element.getText()));
    for (const element of direct) list.removeElement(element);
    for (const name of names) removeUnusedImport(file, name);
    save(file);
    return { status: "edited", file: registryPath };
  }

  const mentions = file
    .getDescendants()
    .filter((node) => Node.isIdentifier(node) && namesDeclaration(node, declaration));
  if (mentions.length === 0 && list) {
    return {
      status: "manual",
      file: registryPath,
      instructions: [
        `"${declaration.key}" reaches ${registryPath} through a spread registry. Remove it from the registry that lists it.`,
      ],
    };
  }
  const lines = [
    ...new Set(
      mentions.map((node) => {
        const line = node.getStartLineNumber();
        return `  line ${line}: ${file.getFullText().split(/\r?\n/)[line - 1]!.trim()}`;
      })
    ),
  ];
  return {
    status: "manual",
    file: registryPath,
    instructions: [
      `Remove "${declaration.key}" from the registry in ${registryPath}, and its import:`,
      ...lines,
    ],
  };
}
