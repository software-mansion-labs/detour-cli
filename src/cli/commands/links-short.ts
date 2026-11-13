import type { CliUI } from "../ui/contract";
import type { LinksRequest } from "../domain/links/api";
import {
  createShortLink,
  deleteShortLink,
  getLinkSettings,
  listShortLinks,
  resolveShortLinkId,
  updateShortLink,
  type ShortLink,
  type ShortLinkInput,
} from "../domain/links/short-links";
import { getLinkStats, getLinkStatsCsv, type LinkStatsQuery } from "../domain/links/stats";
import { requireLinksAuth, type LinksTarget } from "../domain/links/target";
import { resolveCliCommand } from "../domain/resolve-cli";
import { createJsonEmitter } from "../util/json-output";

export type LinksDeps = { fetchImpl?: typeof fetch; now?: Date };

/** The authenticated request a dashboard links command makes; throws with the way to log in. */
export function linksRequest(target: LinksTarget, deps: LinksDeps = {}): LinksRequest {
  const cli = resolveCliCommand(target.projectDir);
  return { auth: requireLinksAuth(target, cli), cli, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
}

/** `links list --json`; the MCP `list_short_links` tool returns the same object. */
export async function linksListReport(target: LinksTarget, input: { search?: string }, deps: LinksDeps = {}) {
  const shortLinks = await listShortLinks(linksRequest(target, deps), input.search);
  return { ok: true, command: "links list", shortLinks, count: shortLinks.length };
}

/** `links create --json`; the MCP `create_short_link` tool returns the same object. */
export async function linksCreateReport(target: LinksTarget, input: ShortLinkInput, deps: LinksDeps = {}) {
  const shortLink = await createShortLink(linksRequest(target, deps), input);
  return { ok: true, command: "links create", shortLink };
}

export type LinksUpdateInput = {
  ref: string;
  parameters?: string;
  webOnlyUrl?: string;
  name?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** `links update --json`; the MCP `update_short_link` tool returns the same object. */
export async function linksUpdateReport(target: LinksTarget, input: LinksUpdateInput, deps: LinksDeps = {}) {
  const req = linksRequest(target, deps);
  const { id } = await resolveShortLinkId(req, input.ref);
  const shortLink = await updateShortLink(req, {
    id,
    ...(input.parameters !== undefined ? { parameters: input.parameters } : {}),
    ...(input.webOnlyUrl !== undefined ? { webOnlyUrl: input.webOnlyUrl } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  });
  return { ok: true, command: "links update", shortLink };
}

/** `links delete --json`; the MCP `delete_short_link` tool returns the same object. */
export async function linksDeleteReport(target: LinksTarget, input: { ref: string }, deps: LinksDeps = {}) {
  const req = linksRequest(target, deps);
  const { id } = await resolveShortLinkId(req, input.ref);
  await deleteShortLink(req, id);
  return { ok: true, command: "links delete", id };
}

/** `links base --json`; the MCP `get_link_settings` tool returns the same object. */
export async function linksBaseReport(target: LinksTarget, deps: LinksDeps = {}) {
  const link = await getLinkSettings(linksRequest(target, deps));
  return { ok: true, command: "links base", link };
}

/** `links stats --json`; the MCP `get_link_stats` tool returns the same object. */
export async function linksStatsReport(target: LinksTarget, query: LinkStatsQuery, deps: LinksDeps = {}) {
  const stats = await getLinkStats(linksRequest(target, deps), query, deps.now);
  return { ok: true, command: "links stats", ...stats };
}

function describeTarget(target: { parameters?: string; webOnlyUrl?: string | null | undefined }): string {
  return target.webOnlyUrl ? `${target.webOnlyUrl} in the browser` : (target.parameters ?? "");
}

function describeShortLink(link: ShortLink): string {
  return [`${link.url}${link.name ? `  ${link.name}` : ""}`, `  opens ${describeTarget({ parameters: link.parameters, webOnlyUrl: link.web_only_url })}`, `  id ${link.id} · created ${link.created_at.slice(0, 10)}`].join("\n");
}

async function confirmWrite(ui: CliUI, yes: boolean | undefined, question: string): Promise<void> {
  if (!(await ui.confirm(question, { defaultYes: Boolean(yes) }))) throw new Error("Cancelled.");
}

export async function runLinksListCommand(ui: CliUI, target: LinksTarget, input: { search?: string; json?: boolean }): Promise<void> {
  const json = createJsonEmitter(Boolean(input.json), ui);
  const report = await linksListReport(target, input.search ? { search: input.search } : {});
  if (!json.enabled) {
    if (report.count === 0) ui.log(input.search ? `No short link matches "${input.search}".` : "No short links yet. Create one with `links create <parameters>`.");
    else ui.note(report.shortLinks.map(describeShortLink).join("\n\n"), `${report.count} short link(s)`);
  }
  json.emit(report);
}

export async function runLinksCreateCommand(ui: CliUI, target: LinksTarget, input: ShortLinkInput & { yes?: boolean; json?: boolean }): Promise<void> {
  const json = createJsonEmitter(Boolean(input.json), ui);
  if (!json.enabled) await confirmWrite(ui, input.yes, `Create a short link that opens ${describeTarget(input)}?`);
  const report = await linksCreateReport(target, {
    ...(input.parameters !== undefined ? { parameters: input.parameters } : {}),
    ...(input.webOnlyUrl !== undefined ? { webOnlyUrl: input.webOnlyUrl } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  });
  if (!json.enabled) ui.note(describeShortLink(report.shortLink), "Created");
  json.emit(report);
}

export async function runLinksUpdateCommand(ui: CliUI, target: LinksTarget, input: LinksUpdateInput & { yes?: boolean; json?: boolean }): Promise<void> {
  const json = createJsonEmitter(Boolean(input.json), ui);
  if (!json.enabled) await confirmWrite(ui, input.yes, `Update short link ${input.ref}?`);
  const report = await linksUpdateReport(target, input);
  if (!json.enabled) ui.note(describeShortLink(report.shortLink), "Updated");
  json.emit(report);
}

export async function runLinksDeleteCommand(ui: CliUI, target: LinksTarget, input: { ref: string; yes?: boolean; json?: boolean }): Promise<void> {
  const json = createJsonEmitter(Boolean(input.json), ui);
  if (!input.yes && !(await ui.confirm(`Delete short link ${input.ref}? Anyone who opens it gets the fallback page.`, { defaultYes: false }))) {
    throw new Error("Cancelled.");
  }
  const report = await linksDeleteReport(target, { ref: input.ref });
  if (!json.enabled) ui.log(`Deleted ${report.id}.`);
  json.emit(report);
}

export async function runLinksBaseCommand(ui: CliUI, target: LinksTarget, input: { json?: boolean }): Promise<void> {
  const json = createJsonEmitter(Boolean(input.json), ui);
  const report = await linksBaseReport(target);
  if (!json.enabled) {
    ui.note(
      [`Base link: ${report.link.url}`, `App hash: ${report.link.app_hash}`, `Fallback: ${report.link.redirect_url ?? "none"}`, `Parameters: ${report.link.params_pass_strategy ?? "default"}`].join("\n"),
      "Link settings"
    );
  }
  json.emit(report);
}

export async function runLinksStatsCommand(ui: CliUI, target: LinksTarget, input: LinkStatsQuery & { format?: "json" | "csv"; json?: boolean }): Promise<void> {
  if (input.format === "csv") {
    process.stdout.write(await getLinkStatsCsv(linksRequest(target), input));
    return;
  }
  const json = createJsonEmitter(Boolean(input.json), ui);
  const report = await linksStatsReport(target, input);
  if (!json.enabled) {
    const columns = report.rows[0] ? Object.keys(report.rows[0]).filter((key) => typeof report.rows[0]![key] !== "object") : [];
    const lines = report.rows.map((row) => columns.map((key) => String(row[key] ?? "")).join("\t"));
    ui.note(
      report.rows.length > 0 ? [columns.join("\t"), ...lines].join("\n") : "No rows in this range.",
      `${report.type} · ${report.range.since} – ${report.range.until} · ${report.platform}`
    );
    if (report.meta?.truncated) ui.log("More rows exist: pass --all for up to 10 000.");
  }
  json.emit(report);
}
