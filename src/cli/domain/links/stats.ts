import { linksCall, type LinksRequest } from "./api";
import { listShortLinks } from "./short-links";

export const LINK_STAT_TYPES = ["overview", "links", "events"] as const;
export type LinkStatType = (typeof LINK_STAT_TYPES)[number];

export const LINK_STAT_PLATFORMS = ["all", "ios", "android"] as const;
export type LinkStatPlatform = (typeof LINK_STAT_PLATFORMS)[number];

/** The dashboard's longest range for one request. */
export const MAX_RANGE_DAYS = 120;
const DEFAULT_RANGE_DAYS = 30;
const DAY_MS = 86_400_000;

export type LinkStatsQuery = {
  type?: LinkStatType;
  since?: string;
  until?: string;
  platform?: LinkStatPlatform;
  /** A short link's hash or URL; only `links` rows can be filtered by it. */
  shortLink?: string;
  /** Every row up to the dashboard's cap of 10 000, instead of the first 1000. */
  all?: boolean;
};

/** `/api/analytics/stats` meta, when asked with `envelope=true`. */
export type LinkStatsMeta = {
  total_rows: number | null;
  returned_rows: number;
  limit: number | null;
  offset: number;
  truncated: boolean;
  next_offset: number | null;
};

export type LinkStats = {
  type: LinkStatType;
  range: { since: string; until: string };
  platform: LinkStatPlatform;
  rows: Record<string, unknown>[];
  meta?: LinkStatsMeta;
};

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(raw: string, flag: string): Date {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw);
  if (Number.isNaN(date.getTime())) throw new Error(`${flag} takes a date such as 2026-10-01 (received "${raw}").`);
  return date;
}

/** The range to ask for: the last 30 days by default, never more than 120. */
export function statsRange(since: string | undefined, until: string | undefined, now = new Date()): { since: string; until: string } {
  const end = until ? parseDay(until, "--until") : now;
  const start = since ? parseDay(since, "--since") : new Date(end.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  if (start > end) throw new Error("--since is after --until.");
  const days = Math.round((Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) throw new Error(`The dashboard serves at most ${MAX_RANGE_DAYS} days per request; this range is ${days}.`);
  return { since: isoDay(start), until: isoDay(end) };
}

function statsQuery(query: LinkStatsQuery, type: LinkStatType, range: { since: string; until: string }, format: "json" | "csv") {
  return {
    type,
    format,
    startDate: range.since,
    endDate: range.until,
    platform: query.platform ?? "all",
    ...(type !== "overview" && query.all ? { limit: "all" } : {}),
    ...(format === "json" ? { envelope: "true" } : {}),
  };
}

function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** The URL stats rows name a short link by. A hash is looked up, since URLs append it to the app hash with no `/`. */
async function shortLinkUrl(req: LinksRequest, ref: string): Promise<string> {
  if (/^https?:\/\//i.test(ref)) return withoutTrailingSlash(ref);
  const link = (await listShortLinks(req)).find((candidate) => candidate.hash === ref || candidate.id === ref);
  if (!link) throw new Error(`No short link with hash or id "${ref}". For a deleted link, pass its URL.`);
  return withoutTrailingSlash(link.url);
}

/** Daily stats rows. `--short-link` switches to `links` rows and filters them, as only they name the link. */
export async function getLinkStats(req: LinksRequest, query: LinkStatsQuery, now = new Date()): Promise<LinkStats> {
  const type = query.type ?? (query.shortLink ? "links" : "overview");
  if (query.shortLink && type !== "links") throw new Error("--short-link works only with --type links.");
  const range = statsRange(query.since, query.until, now);
  const url = query.shortLink ? await shortLinkUrl(req, query.shortLink) : undefined;
  const { data } = await linksCall<{ meta?: LinkStatsMeta; rows?: Record<string, unknown>[] } | Record<string, unknown>[]>(req, "GET", "/api/analytics/stats", {
    query: statsQuery(query, type, range, "json"),
  });
  const rows = Array.isArray(data) ? data : (data.rows ?? []);
  const meta = Array.isArray(data) ? undefined : data.meta;
  return {
    type,
    range,
    platform: query.platform ?? "all",
    rows: url ? rows.filter((row) => typeof row["short_link"] === "string" && withoutTrailingSlash(row["short_link"]) === url) : rows,
    ...(meta ? { meta } : {}),
  };
}

/** The same rows as CSV, exactly as the dashboard formats them. */
export async function getLinkStatsCsv(req: LinksRequest, query: LinkStatsQuery, now = new Date()): Promise<string> {
  const type = query.type ?? "overview";
  if (query.shortLink) throw new Error("--short-link works only with JSON output; drop --format csv.");
  const { data } = await linksCall<string>(req, "GET", "/api/analytics/stats", { query: statsQuery(query, type, statsRange(query.since, query.until, now), "csv"), text: true });
  return data;
}
