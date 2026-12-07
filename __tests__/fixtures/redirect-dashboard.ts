import { BASE_URL } from "../../src/config";

/** Test-only: the CLI always calls the hosted dashboard, so tests send those calls to a local fake instead. */
export function redirectDashboard(target: string): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return realFetch(url.startsWith(BASE_URL) ? `${target}${url.slice(BASE_URL.length)}` : input, init);
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

/** Set by tests that run the CLI in a child process with this file preloaded. */
const target = process.env["DETOUR_TEST_DASHBOARD"];
if (target) redirectDashboard(target);
