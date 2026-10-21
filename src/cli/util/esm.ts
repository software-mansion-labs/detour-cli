/**
 * This package compiles to CommonJS, where TypeScript rewrites `import()` into `require()`, which
 * breaks ESM-only dependencies. Building the import through `Function` keeps it a native import.
 */
const nativeImport = new Function("specifier", "return import(specifier);") as (
  specifier: string
) => Promise<unknown>;

export async function importEsm<T>(specifier: string): Promise<T> {
  return (await nativeImport(specifier)) as T;
}
