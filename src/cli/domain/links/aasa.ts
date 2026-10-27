/** One app's entry in `applinks.details`, in either format Apple accepts. */
export type AasaDetail = {
  appIDs: string[];
  /** Legacy patterns, matched in order; a `NOT ` prefix excludes. */
  paths?: string[];
  /** Modern patterns, matched in order. */
  components?: AasaComponent[];
};

export type AasaComponent = {
  "/"?: string;
  "?"?: string | Record<string, string>;
  "#"?: string;
  exclude?: boolean;
};

export type Aasa = {
  details: AasaDetail[];
  /** Whether the file mixes `appID`/`paths` with `appIDs`/`components`. */
  mixedFormat: boolean;
};

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The `applinks` section of an apple-app-site-association file, or null when there is none. */
export function parseAasa(json: unknown): Aasa | null {
  const applinks = (json as { applinks?: { details?: unknown } } | null)?.applinks;
  if (!applinks || !Array.isArray(applinks.details)) return null;
  let legacy = false;
  let modern = false;
  const details = (applinks.details as Record<string, unknown>[]).map((entry) => {
    const appIDs = [...(typeof entry["appID"] === "string" ? [entry["appID"]] : []), ...asStrings(entry["appIDs"])];
    if ("appID" in entry || "paths" in entry) legacy = true;
    if ("appIDs" in entry || "components" in entry) modern = true;
    const detail: AasaDetail = { appIDs };
    if (Array.isArray(entry["paths"])) detail.paths = asStrings(entry["paths"]);
    if (Array.isArray(entry["components"])) detail.components = entry["components"] as AasaComponent[];
    return detail;
  });
  return { details, mixedFormat: legacy && modern };
}

/** Apple's wildcards: `*` is any run of characters, `?` is exactly one. Case-insensitive, as iOS matches. */
export function wildcardMatch(pattern: string, value: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "is").test(value);
}

function componentMatches(component: AasaComponent, url: URL): boolean {
  const pathPattern = component["/"];
  if (pathPattern !== undefined && !wildcardMatch(pathPattern, decodeURIComponent(url.pathname))) return false;
  const query = component["?"];
  if (typeof query === "string" && !wildcardMatch(query, url.search.replace(/^\?/, ""))) return false;
  if (query && typeof query === "object") {
    for (const [key, pattern] of Object.entries(query)) {
      const value = url.searchParams.get(key);
      if (value === null || !wildcardMatch(pattern, value)) return false;
    }
  }
  const fragment = component["#"];
  if (fragment !== undefined && !wildcardMatch(fragment, url.hash.replace(/^#/, ""))) return false;
  return true;
}

/**
 * Whether iOS would open `url` in the app this entry describes: the first matching pattern decides.
 * Legacy `paths` match the path alone.
 */
export function detailMatchesUrl(detail: AasaDetail, url: URL): boolean {
  if (detail.components) {
    for (const component of detail.components) {
      if (componentMatches(component, url)) return !component.exclude;
    }
    return false;
  }
  const pathname = decodeURIComponent(url.pathname);
  for (const pattern of detail.paths ?? []) {
    if (pattern.startsWith("NOT ")) {
      if (wildcardMatch(pattern.slice(4), pathname)) return false;
    } else if (wildcardMatch(pattern, pathname)) {
      return true;
    }
  }
  return false;
}

/** The entry for `TEAMID.bundleId`, or, without a Team ID, the entries for that bundle ID under any team. */
export function findAppDetails(aasa: Aasa, bundleId: string, teamId?: string): AasaDetail[] {
  return aasa.details.filter((detail) =>
    detail.appIDs.some((appID) => (teamId ? appID === `${teamId}.${bundleId}` : appID.endsWith(`.${bundleId}`)))
  );
}
