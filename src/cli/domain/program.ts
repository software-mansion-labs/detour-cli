import fs from "node:fs";
import path from "node:path";
import { Project, ScriptKind, type SourceFile } from "ts-morph";
import type { ProjectConfig } from "./config";

/**
 * The one TypeScript program a command works on, built from the config's tsconfig. Only the registry
 * and what it imports are loaded, unless `withTsconfigFiles` adds every file the tsconfig includes.
 */
export function openProgram(
  config: ProjectConfig,
  opts: { withTsconfigFiles?: boolean } = {}
): Project {
  const project = new Project({
    tsConfigFilePath: config.tsconfigPath,
    skipAddingFilesFromTsConfig: !opts.withTsconfigFiles,
  });
  project.addSourceFileAtPathIfExists(config.registryPath);
  project.resolveSourceFileDependencies();
  return project;
}

/** A file on its own, outside any program: enough to read what it imports, exports and calls. */
export function parseFile(file: string): SourceFile {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { allowJs: true, jsx: 4 } });
  return project.createSourceFile(file, fs.readFileSync(file, "utf8"), {
    scriptKind: path.extname(file).endsWith("x") ? ScriptKind.TSX : ScriptKind.TS,
  });
}
