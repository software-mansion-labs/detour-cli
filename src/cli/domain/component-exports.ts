import { Node, Project, ScriptKind, SyntaxKind, type SourceFile } from "ts-morph";

/** Static analysis of what a variant file exports: the experiment file imports each component by name. */

type ComponentExportResolution =
  | { ok: true; exportName: "default" | string; isDefault: boolean }
  | { ok: false; reason: string; candidates: string[] };

type VariantExports = {
  /** Every exported binding, `default` included. */
  names: Set<string>;
  /** Exports that plausibly name a React component. */
  componentCandidates: string[];
  hasDefault: boolean;
  /** True when the file re-exports from elsewhere, which this cannot see through. */
  hasStarExport: boolean;
};

function createSourceFile(source: string, fileName: string): SourceFile {
  const project = new Project({
    useInMemoryFileSystem: true,
    skipFileDependencyResolution: true,
    compilerOptions: { allowJs: true, jsx: 4 },
  });
  return project.createSourceFile(fileName, source, {
    scriptKind: fileName.endsWith("x") ? ScriptKind.TSX : ScriptKind.TS,
    overwrite: true,
  });
}

/** PascalCase is the convention React itself relies on to tell components from helpers. */
function looksLikeComponentName(name: string): boolean {
  return /^[A-Z][A-Za-z0-9_]*$/.test(name);
}

export function readVariantExports(
  source: string,
  fileName = "Variant.tsx"
): VariantExports {
  const names = new Set<string>();
  const componentCandidates: string[] = [];
  let hasDefault = false;
  let hasStarExport = false;

  let file: SourceFile;
  try {
    file = createSourceFile(source, fileName);
  } catch {
    return { names, componentCandidates, hasDefault, hasStarExport };
  }

  for (const declaration of file.getExportDeclarations()) {
    if (declaration.isNamespaceExport()) {
      hasStarExport = true;
      continue;
    }
    for (const specifier of declaration.getNamedExports()) {
      const name = specifier.getAliasNode()?.getText() ?? specifier.getName();
      names.add(name);
      if (looksLikeComponentName(name)) componentCandidates.push(name);
    }
  }

  if (file.getDefaultExportSymbol()) {
    hasDefault = true;
    names.add("default");
  }

  for (const [name, declarations] of file.getExportedDeclarations()) {
    if (name === "default") {
      hasDefault = true;
      names.add("default");
      continue;
    }
    names.add(name);

    if (!looksLikeComponentName(name)) continue;

    const isComponentLike = declarations.some(
      (declaration) =>
        Node.isFunctionDeclaration(declaration) ||
        Node.isClassDeclaration(declaration) ||
        Node.isVariableDeclaration(declaration) ||
        declaration.getKind() === SyntaxKind.ArrowFunction ||
        declaration.getKind() === SyntaxKind.FunctionExpression ||
        declaration.getKind() === SyntaxKind.CallExpression
    );
    if (isComponentLike && !componentCandidates.includes(name)) {
      componentCandidates.push(name);
    }
  }

  return { names, componentCandidates, hasDefault, hasStarExport };
}

/**
 * The export the experiment file renders: a default export, then one named after the file or its
 * last dotted segment, then the only PascalCase candidate. Anything else is an error.
 */
export function resolveComponentExport(
  source: string,
  expectedName: string,
  fileName = "Variant.tsx"
): ComponentExportResolution {
  const exports = readVariantExports(source, fileName);

  if (exports.hasDefault) {
    return { ok: true, exportName: "default", isDefault: true };
  }

  const shortName = expectedName.split(".").pop() ?? expectedName;
  for (const candidate of [expectedName, shortName]) {
    if (exports.names.has(candidate)) {
      return { ok: true, exportName: candidate, isDefault: false };
    }
  }

  if (exports.componentCandidates.length === 1) {
    return { ok: true, exportName: exports.componentCandidates[0]!, isDefault: false };
  }

  if (exports.componentCandidates.length === 0) {
    return {
      ok: false,
      reason: exports.hasStarExport
        ? "it only re-exports from another module, so the component cannot be identified here"
        : "it exports no component. Add a default export, or export one named after the file",
      candidates: [],
    };
  }

  return {
    ok: false,
    reason: `it exports ${exports.componentCandidates.length} possible components and none is named "${shortName}". Add a default export, or rename one of them to match the file`,
    candidates: exports.componentCandidates,
  };
}
