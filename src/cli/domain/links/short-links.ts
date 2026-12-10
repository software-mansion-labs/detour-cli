import { linksCall, type LinksRequest } from "./api";

/** A short link as `/api/manage/short-links` returns it. `parameters` is the path and query it opens. */
export type ShortLink = {
  id: string;
  hash: string;
  url: string;
  parameters: string;
  name: string | null;
  metadata: Record<string, unknown> | null;
  /** Set on a web-only link, which always opens this page in the browser; its `parameters` is "". Older dashboards omit it. */
  web_only_url?: string | null;
  link_id: string;
  created_at: string;
};

/** The App's base link, as `/api/manage/links` returns it. */
export type LinkSettings = {
  id: string;
  url: string;
  redirect_url: string | null;
  params_pass_strategy: string | null;
  specific_params: unknown;
  created_at: string;
  app_hash: string;
};

const SHORT_LINKS = "/api/manage/short-links";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The App's short links, newest first. The dashboard returns at most 1000 and has no pagination. */
export async function listShortLinks(req: LinksRequest, search?: string): Promise<ShortLink[]> {
  const { data } = await linksCall<ShortLink[]>(req, "GET", SHORT_LINKS);
  if (!search) return data;
  const needle = search.toLowerCase();
  return data.filter((link) => [link.name, link.parameters, link.url, link.hash, link.web_only_url].some((field) => field?.toLowerCase().includes(needle)));
}

/** Exactly one of `parameters` (opens the app) and `webOnlyUrl` (opens a web page in the browser). */
export type ShortLinkInput = {
  parameters?: string;
  webOnlyUrl?: string;
  name?: string;
  metadata?: Record<string, unknown> | null;
};

export async function createShortLink(req: LinksRequest, input: ShortLinkInput): Promise<ShortLink> {
  const { webOnlyUrl, ...rest } = input;
  if (webOnlyUrl !== undefined && rest.parameters) throw new Error("A web-only link has no parameters: pass parameters or a web-only URL, not both.");
  if (webOnlyUrl === undefined && !rest.parameters) throw new Error("Pass the parameters the link opens in the app, or a web-only URL.");
  const body = webOnlyUrl !== undefined ? { ...rest, web_only_url: webOnlyUrl } : rest;
  const { data } = await linksCall<ShortLink>(req, "POST", SHORT_LINKS, { body });
  return data;
}

/** Absent fields stay as they are; `null` clears `name` or `metadata`. `webOnlyUrl` changes only on a web-only link. */
export type ShortLinkUpdate = {
  id: string;
  parameters?: string;
  webOnlyUrl?: string;
  name?: string | null;
  metadata?: Record<string, unknown> | null;
};

export async function updateShortLink(req: LinksRequest, update: ShortLinkUpdate): Promise<ShortLink> {
  const { webOnlyUrl, ...rest } = update;
  if (rest.parameters === undefined && webOnlyUrl === undefined && rest.name === undefined && rest.metadata === undefined) {
    throw new Error("Nothing to update: pass parameters, a web-only URL, name or metadata.");
  }
  if (rest.parameters !== undefined && webOnlyUrl !== undefined) throw new Error("Pass parameters or a web-only URL, not both: a link opens the app or a web page.");
  const body = webOnlyUrl !== undefined ? { ...rest, web_only_url: webOnlyUrl } : rest;
  const { data } = await linksCall<ShortLink>(req, "PATCH", SHORT_LINKS, { body });
  return data;
}

export async function deleteShortLink(req: LinksRequest, id: string): Promise<{ id: string }> {
  await linksCall<unknown>(req, "DELETE", SHORT_LINKS, { query: { id } });
  return { id };
}

/** A short link's id from its id, its hash or its URL. */
export async function resolveShortLinkId(req: LinksRequest, ref: string): Promise<ShortLink | { id: string }> {
  if (UUID.test(ref)) return { id: ref };
  const links = await listShortLinks(req);
  const normalized = ref.replace(/\/+$/, "");
  const match = links.find((link) => link.hash === ref || link.url.replace(/\/+$/, "") === normalized || link.url.endsWith(`/${ref}`));
  if (!match) throw new Error(`No short link with id, hash or URL "${ref}". Run \`links list\` to see them.`);
  return match;
}

export async function getLinkSettings(req: LinksRequest): Promise<LinkSettings> {
  const { data } = await linksCall<LinkSettings>(req, "GET", "/api/manage/links");
  return data;
}

/** `--metadata` as JSON, or `@file` holding JSON. `null` clears it on update. */
export function parseMetadataArg(raw: string, readFile: (file: string) => string): Record<string, unknown> | null {
  const text = raw.startsWith("@") ? readFile(raw.slice(1)) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("--metadata takes JSON, or @file with JSON, e.g. '{\"title\":\"Summer sale\"}'.");
  }
  if (parsed === null) return null;
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--metadata must be a JSON object.");
  return parsed as Record<string, unknown>;
}
