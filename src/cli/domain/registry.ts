import fs from "node:fs";
import path from "node:path";
import {
  Node,
  SyntaxKind,
  type CallExpression,
  type Project,
  type SourceFile,
} from "ts-morph";
import { PACKAGE_NAME } from "../../constants";
import type { ProjectConfig } from "./config";
import { componentOfExperimentFile } from "./experiment-file";
import { openProgram } from "./program";
import { validateExperimentKey, validateMetricName } from "./validate";
import { VARIANT_LETTERS_RULE, variantLettersProblem } from "./variant-letters";

export type RegistryEntry = {
  kind: "experiment" | "flag";
  key: string;
  /** Contiguous letters from A. A flag's A is the flag off. */
  variants: string[];
  /**
   * The component a component experiment replaces, relative to its file and without an extension.
   * Set when the file is `<Base>.tsx` and imports, or sits beside, a variant file of `<Base>`.
   */
  component?: string;
  exposure: "mount" | "manual";
  /** Metric names; empty for a flag. */
  metrics: string[];
  /** A flag's declared default: one of its variants. */
  default?: string;
  /** The declared payloads, one per variant. */
  payloads?: Record<string, JsonObject>;
  /** Absolute path of the declaration's file. */
  file: string;
  /** The name the declaration's file exports it under (`default` for a default export). */
  exportName: string;
};

export type RegistryResult = {
  entries: RegistryEntry[];
  errors: string[];
  /** Every registry file read, the config's own first. */
  registryFiles: string[];
};

type DefineName = "defineExperiment" | "defineFlag" | "defineRegistry";
const DEFINE_NAMES = new Set<string>(["defineExperiment", "defineFlag", "defineRegistry"]);

const EXPERIMENT_FIELDS = new Set(["key", "variants", "exposure", "metrics", "payloads"]);
const FLAG_FIELDS = new Set(["key", "variants", "default", "exposure", "payloads"]);

type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** Strips wrappers that do not change the value: parentheses, `as const`, `satisfies`, `!`. */
export function unwrap(expression: Node | undefined): Node | undefined {
  let node = expression;
  while (
    node &&
    (Node.isParenthesizedExpression(node) ||
      Node.isAsExpression(node) ||
      Node.isSatisfiesExpression(node) ||
      Node.isNonNullExpression(node))
  ) {
    node = node.getExpression();
  }
  return node;
}

/**
 * Which SDK function a call invokes, if it is one: the callee must be imported
 * from the package, by name or through a namespace import.
 */
export function defineCallName(call: CallExpression): DefineName | null {
  const callee = call.getExpression();
  if (Node.isIdentifier(callee)) {
    for (const declaration of callee.getSymbol()?.getDeclarations() ?? []) {
      if (!Node.isImportSpecifier(declaration)) continue;
      if (declaration.getImportDeclaration().getModuleSpecifierValue() !== PACKAGE_NAME) continue;
      const name = declaration.getName();
      return DEFINE_NAMES.has(name) ? (name as DefineName) : null;
    }
    return null;
  }
  if (Node.isPropertyAccessExpression(callee)) {
    const target = callee.getExpression();
    if (!Node.isIdentifier(target)) return null;
    const name = callee.getName();
    if (!DEFINE_NAMES.has(name)) return null;
    for (const declaration of target.getSymbol()?.getDeclarations() ?? []) {
      if (!Node.isNamespaceImport(declaration)) continue;
      const importDeclaration = declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
      if (importDeclaration?.getModuleSpecifierValue() === PACKAGE_NAME) return name as DefineName;
    }
  }
  return null;
}

export type DeclarationCall = {
  call: CallExpression;
  kind: "defineExperiment" | "defineFlag";
  /** The name the file exports the declaration under, or null when it does not export it. */
  exportName: string | null;
};

/** The `defineExperiment` and `defineFlag` calls a file makes, told by their import from the package. */
export function declarationCalls(file: SourceFile): DeclarationCall[] {
  return file.getDescendantsOfKind(SyntaxKind.CallExpression).flatMap((call) => {
    const kind = defineCallName(call);
    if (kind !== "defineExperiment" && kind !== "defineFlag") return [];
    let owner = call.getParent();
    while (owner && unwrap(owner) !== owner) owner = owner.getParent();
    return [{ call, kind, exportName: owner ? exportNameOf(owner) : null }];
  });
}

export type Definition = {
  call: CallExpression;
  /** The node the value is declared on: a variable declaration or `export default`. */
  declaration: Node;
};

/**
 * Follows an expression (an identifier, possibly imported and re-exported) to the
 * call that defines its value. Returns null when it leads anywhere else.
 */
export function resolveDefinition(expression: Node | undefined, seen = new Set<Node>()): Definition | null {
  const node = unwrap(expression);
  if (!node || seen.has(node)) return null;
  seen.add(node);

  if (Node.isCallExpression(node)) {
    const owner = node.getParent();
    return { call: node, declaration: owner ?? node };
  }
  if (!Node.isIdentifier(node)) return null;

  let symbol = node.getSymbol();
  if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
  for (const declaration of symbol?.getDeclarations() ?? []) {
    if (Node.isVariableDeclaration(declaration)) {
      const initializer = unwrap(declaration.getInitializer());
      if (initializer && Node.isCallExpression(initializer)) {
        return { call: initializer, declaration };
      }
      const followed = resolveDefinition(initializer, seen);
      if (followed) return followed;
    }
    if (Node.isExportAssignment(declaration)) {
      const target = unwrap(declaration.getExpression());
      if (target && Node.isCallExpression(target)) {
        return { call: target, declaration };
      }
      const followed = resolveDefinition(target, seen);
      if (followed) return followed;
    }
  }
  return null;
}

/** The name `file` exports `declaration` under, preferring its own name. */
export function exportNameOf(declaration: Node): string | null {
  if (Node.isExportAssignment(declaration)) return "default";
  const file = declaration.getSourceFile();
  const names: string[] = [];
  for (const [name, nodes] of file.getExportedDeclarations()) {
    if (nodes.includes(declaration as never)) names.push(name);
  }
  if (names.length === 0) return null;
  const own = Node.isVariableDeclaration(declaration) ? declaration.getName() : null;
  if (own && names.includes(own)) return own;
  return names.sort()[0]!;
}

type Literal = string | boolean | string[];

function literalValue(expression: Node | undefined): Literal | undefined {
  const node = unwrap(expression);
  if (!node) return undefined;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralValue();
  }
  if (Node.isTrueLiteral(node)) return true;
  if (Node.isFalseLiteral(node)) return false;
  if (Node.isArrayLiteralExpression(node)) {
    const values: string[] = [];
    for (const element of node.getElements()) {
      const inner = unwrap(element);
      if (!inner || !(Node.isStringLiteral(inner) || Node.isNoSubstitutionTemplateLiteral(inner))) {
        return undefined;
      }
      values.push(inner.getLiteralValue());
    }
    return values;
  }
  return undefined;
}

/** A JSON value written in place, wrapped so that `null` is distinguishable from "not a literal". */
function jsonLiteral(expression: Node | undefined): { value: JsonValue } | undefined {
  const node = unwrap(expression);
  if (!node) return undefined;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return { value: node.getLiteralValue() };
  }
  if (Node.isNumericLiteral(node)) return { value: node.getLiteralValue() };
  if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.MinusToken) {
    const operand = node.getOperand();
    return Node.isNumericLiteral(operand) ? { value: -operand.getLiteralValue() } : undefined;
  }
  if (Node.isTrueLiteral(node)) return { value: true };
  if (Node.isFalseLiteral(node)) return { value: false };
  if (Node.isNullLiteral(node)) return { value: null };
  if (Node.isArrayLiteralExpression(node)) {
    const values: JsonValue[] = [];
    for (const element of node.getElements()) {
      const inner = jsonLiteral(element);
      if (!inner) return undefined;
      values.push(inner.value);
    }
    return { value: values };
  }
  if (Node.isObjectLiteralExpression(node)) {
    const object: JsonObject = {};
    for (const property of node.getProperties()) {
      if (!Node.isPropertyAssignment(property)) return undefined;
      const nameNode = property.getNameNode();
      if (!Node.isIdentifier(nameNode) && !Node.isStringLiteral(nameNode)) return undefined;
      const inner = jsonLiteral(property.getInitializer());
      if (!inner) return undefined;
      object[Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : nameNode.getText()] = inner.value;
    }
    return { value: object };
  }
  return undefined;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The nearest `package.json` above `dir`, which decides what package a file is in. */
export function packageRootOf(dir: string): string | null {
  let current = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(current, "package.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

class RegistryReader {
  readonly entries: RegistryEntry[] = [];
  readonly errors: string[] = [];
  readonly registryFiles: string[] = [];
  private readonly byKey = new Map<string, RegistryEntry>();
  private readonly visitedRegistries = new Set<Node>();

  constructor(private readonly config: ProjectConfig) {}

  display(file: string): string {
    return path.relative(this.config.dir, file).replace(/\\/g, "/") || path.basename(file);
  }

  readRoot(file: SourceFile): void {
    const shown = this.display(file.getFilePath());
    const exportAssignment = file.getExportAssignment((e) => !e.isExportEquals());
    const defaultSymbol = file.getDefaultExportSymbol();
    if (!exportAssignment && !defaultSymbol) {
      this.errors.push(`${shown} has no default export. Add: export default defineRegistry([...]);`);
      return;
    }
    const definition = exportAssignment
      ? resolveDefinition(exportAssignment.getExpression())
      : resolveDefinition(
          defaultSymbol
            ?.getDeclarations()
            .find((d) => Node.isVariableDeclaration(d) || Node.isExportAssignment(d))
        );
    if (!definition || defineCallName(definition.call) !== "defineRegistry") {
      this.errors.push(
        `${shown}: the default export must be defineRegistry([...]) from "${PACKAGE_NAME}".`
      );
      return;
    }
    this.readRegistryCall(definition.call);
  }

  private readRegistryCall(call: CallExpression): void {
    if (this.visitedRegistries.has(call)) return;
    this.visitedRegistries.add(call);
    const file = call.getSourceFile();
    this.registryFiles.push(file.getFilePath());
    const shown = this.display(file.getFilePath());

    const list = unwrap(call.getArguments()[0]);
    if (!list || !Node.isArrayLiteralExpression(list)) {
      this.errors.push(`${shown}: defineRegistry takes an array literal of declarations.`);
      return;
    }

    for (const element of list.getElements()) {
      if (Node.isSpreadElement(element)) {
        const inner = element.getExpression();
        const definition = resolveDefinition(inner);
        if (!definition || defineCallName(definition.call) !== "defineRegistry") {
          this.errors.push(
            `${shown}: "...${inner.getText()}" does not resolve to a defineRegistry([...]) call.`
          );
          continue;
        }
        this.readRegistryCall(definition.call);
        continue;
      }

      if (!Node.isIdentifier(unwrap(element) ?? element)) {
        this.errors.push(
          `${shown}: "${element.getText()}" must name a declaration, or spread another registry.`
        );
        continue;
      }

      const definition = resolveDefinition(element);
      const kind = definition ? defineCallName(definition.call) : null;
      if (!definition || (kind !== "defineExperiment" && kind !== "defineFlag")) {
        this.errors.push(
          `${shown}: "${element.getText()}" does not resolve to a defineExperiment or defineFlag call.`
        );
        continue;
      }
      this.readDeclaration(definition, kind);
    }
  }

  /** A declaration reached through two registries is still one entry. */
  private readDeclaration(definition: Definition, kind: "defineExperiment" | "defineFlag"): void {
    const file = definition.call.getSourceFile().getFilePath();
    const shown = this.display(file);
    const exportName = exportNameOf(definition.declaration);
    if (!exportName) {
      this.errors.push(`${shown}: the ${kind} call must be exported, so hooks can import it.`);
      return;
    }

    const argument = unwrap(definition.call.getArguments()[0]);
    if (!argument || !Node.isObjectLiteralExpression(argument)) {
      this.errors.push(`${shown}: ${kind} takes an object literal.`);
      return;
    }

    const allowed = kind === "defineExperiment" ? EXPERIMENT_FIELDS : FLAG_FIELDS;
    const fields: Record<string, Literal> = {};
    let payloads: JsonObject | undefined;
    const errorsBefore = this.errors.length;
    const fail = (message: string) => {
      this.errors.push(`${shown}: ${message}`);
    };

    for (const property of argument.getProperties()) {
      if (!Node.isPropertyAssignment(property)) {
        const name = Node.isShorthandPropertyAssignment(property) ? property.getName() : property.getText();
        fail(`"${name}" must be a literal (a string, an array of strings, or a boolean), written in place.`);
        continue;
      }
      const nameNode = property.getNameNode();
      const name = Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : nameNode.getText();
      if (!allowed.has(name)) {
        fail(`"${name}" is not a ${kind} field.`);
        continue;
      }
      if (name === "payloads") {
        const json = jsonLiteral(property.getInitializer())?.value;
        if (isJsonObject(json)) payloads = json;
        else fail(`"payloads" must be an object of JSON literals, written in place.`);
        continue;
      }
      const value = literalValue(property.getInitializer());
      if (value === undefined) {
        fail(`"${name}" must be a literal (a string, an array of strings, or a boolean), written in place.`);
        continue;
      }
      fields[name] = value;
    }
    if (this.errors.length > errorsBefore) return;

    const entry = kind === "defineExperiment"
      ? this.experimentEntry(
          fields,
          fail,
          file,
          exportName,
          definition.call.getSourceFile()
        )
      : this.flagEntry(fields, fail, file, exportName);
    if (entry && payloads) {
      const checked = this.checkedPayloads(payloads, entry.variants, fail);
      if (checked) entry.payloads = checked;
    }
    if (!entry || this.errors.length > errorsBefore) return;

    const existing = this.byKey.get(entry.key);
    if (existing) {
      if (existing.file !== entry.file || existing.exportName !== entry.exportName) {
        this.errors.push(
          `Duplicate key "${entry.key}": ${this.display(existing.file)} and ${this.display(entry.file)}.`
        );
      }
      return;
    }
    const sharing = this.entries.find((other) => other.file === entry.file && (other.component || entry.component));
    if (sharing) {
      this.errors.push(
        `${shown} declares both "${sharing.key}" and "${entry.key}". An experiment file holds one declaration; move the other to its own file.`
      );
      return;
    }
    this.byKey.set(entry.key, entry);
    this.entries.push(entry);
  }

  private checkedKey(fields: Record<string, Literal>, fail: (m: string) => void): string | null {
    const key = fields["key"];
    if (typeof key !== "string") {
      fail(key === undefined ? `"key" is required.` : `"key" must be a string.`);
      return null;
    }
    const problem = validateExperimentKey(key);
    if (problem) {
      fail(`invalid key "${key}": ${problem}`);
      return null;
    }
    return key;
  }

  /** Two to six letters, contiguous from A; `["A", "B"]` when the declaration names none. */
  private checkedVariants(fields: Record<string, Literal>, fail: (m: string) => void): string[] | null {
    const variants = fields["variants"] ?? ["A", "B"];
    if (!Array.isArray(variants)) {
      fail(`"variants" must be an array of letters.`);
      return null;
    }
    if (variantLettersProblem(variants)) {
      fail(`"variants" must be ${VARIANT_LETTERS_RULE} (got ${JSON.stringify(variants)}).`);
      return null;
    }
    return variants as string[];
  }

  private checkedExposure(fields: Record<string, Literal>, fail: (m: string) => void): "mount" | "manual" | null {
    const exposure = fields["exposure"] ?? "mount";
    if (exposure !== "mount" && exposure !== "manual") {
      fail(`"exposure" must be "mount" or "manual".`);
      return null;
    }
    return exposure;
  }

  /** `payloads` needs exactly one JSON object per variant. */
  private checkedPayloads(
    payloads: JsonObject,
    names: readonly string[],
    fail: (m: string) => void
  ): Record<string, JsonObject> | null {
    const checked: Record<string, JsonObject> = {};
    let valid = true;
    for (const name of names) {
      const payload = payloads[name];
      if (isJsonObject(payload)) {
        checked[name] = payload;
        continue;
      }
      valid = false;
      fail(
        payload === undefined
          ? `"payloads" has no entry for "${name}"; it needs one object for each of ${names.join(", ")}.`
          : `the payload for "${name}" must be an object.`
      );
    }
    for (const name of Object.keys(payloads)) {
      if (names.includes(name)) continue;
      valid = false;
      fail(`"payloads" has an entry for "${name}", which is not one of ${names.join(", ")}.`);
    }
    return valid ? checked : null;
  }

  private experimentEntry(
    fields: Record<string, Literal>,
    fail: (m: string) => void,
    file: string,
    exportName: string,
    source: SourceFile
  ): RegistryEntry | null {
    const key = this.checkedKey(fields, fail);
    const exposure = this.checkedExposure(fields, fail);
    const variants = this.checkedVariants(fields, fail);

    const metrics = fields["metrics"] ?? [];
    if (!Array.isArray(metrics)) {
      fail(`"metrics" must be an array of metric names.`);
    } else {
      for (const metric of metrics) {
        const problem = validateMetricName(metric);
        if (problem) fail(`invalid metric "${metric}": ${problem}`);
      }
      const duplicate = metrics.find((metric, i) => metrics.indexOf(metric) !== i);
      if (duplicate) fail(`metric "${duplicate}" is listed twice.`);
    }

    const component = componentOfExperimentFile(source);

    if (!key || !exposure || !variants || !Array.isArray(metrics)) return null;
    return {
      kind: "experiment",
      key,
      variants,
      ...(component ? { component } : {}),
      exposure,
      metrics,
      file,
      exportName,
    };
  }

  private flagEntry(
    fields: Record<string, Literal>,
    fail: (m: string) => void,
    file: string,
    exportName: string
  ): RegistryEntry | null {
    const key = this.checkedKey(fields, fail);
    const exposure = this.checkedExposure(fields, fail);
    const variants = this.checkedVariants(fields, fail);

    const defaultVariant = fields["default"] ?? "A";
    const defaultIsVariant = typeof defaultVariant === "string" && (!variants || variants.includes(defaultVariant));
    if (!defaultIsVariant) {
      fail(
        `"default" must be one of the flag's variants${variants ? ` (${variants.join(", ")})` : ""}: ` +
          `"A" is the flag off (got ${JSON.stringify(defaultVariant)}).`
      );
    }
    if (!key || !exposure || !variants || !defaultIsVariant) return null;
    return {
      kind: "flag",
      key,
      variants,
      exposure,
      metrics: [],
      default: defaultVariant,
      file,
      exportName,
    };
  }
}

/**
 * Reads the registry a config points at, following each entry to its `defineExperiment` or
 * `defineFlag` call. Everything is read statically, so declarations must use literal fields.
 */
export function readRegistry(project: Project, config: ProjectConfig): RegistryResult {
  const reader = new RegistryReader(config);
  const file = project.getSourceFile(config.registryPath);
  if (!file) {
    return {
      entries: [],
      errors: [`The registry ${config.registryPath} (from ${config.path}) does not exist.`],
      registryFiles: [],
    };
  }
  reader.readRoot(file);
  return { entries: reader.entries, errors: reader.errors, registryFiles: reader.registryFiles };
}

/**
 * The registry's entries for commands that only list keys: an unreadable
 * registry lists nothing rather than failing a dashboard-only command.
 */
export function registryEntries(config: ProjectConfig): RegistryEntry[] {
  try {
    return readRegistry(openProgram(config), config).entries;
  } catch {
    return [];
  }
}

export function registryKeys(config: ProjectConfig): string[] {
  return registryEntries(config).map((entry) => entry.key);
}
