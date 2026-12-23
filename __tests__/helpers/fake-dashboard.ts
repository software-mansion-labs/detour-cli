import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { CliUI } from "../../src/cli/ui/contract";

/** The only App and CLI Key the fake dashboard accepts. */
export const FAKE_APP_ID = "11111111-2222-3333-4444-555555555555";
export const GOOD_KEY = "good-cli-key-0123456789";

/** The one feature flag the fake dashboard holds; GET and PATCH on it return it as stored. */
export const FAKE_FLAG_KEY = "DarkMode";

type LoginKeys = { cliKey: string; appId: string; publishableKey: string };

export type FakeDashboard = {
  url: string;
  /** What /cli-login does on "Authorize CLI": a one-time code for `keys`, bound to the CLI's challenge. */
  issueLoginCode(codeChallenge: string, keys: LoginKeys): string;
  /** How many codes were traded for keys. */
  exchanges(): number;
  /** The next exchange answers with this status and raw body instead of trading the code. */
  failNextExchange(status: number, body: string): void;
  /** Every Screen Map committed, with the path it was posted to. */
  committedMaps(): Array<{ path: string; map: Record<string, unknown> }>;
  close(): Promise<void>;
};

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const FLAG_RECORD = {
  key: FAKE_FLAG_KEY,
  name: "Dark mode",
  kind: "flag",
  status: "running",
  variants: ["A", "B"],
  rolloutPercent: 0,
  metrics: [],
};

export async function startFakeDashboard(): Promise<FakeDashboard> {
  const codes = new Map<string, { codeChallenge: string; keys: LoginKeys }>();
  let exchanges = 0;
  let nextExchangeFailure: { status: number; body: string } | null = null;
  const assets = new Set<string>();
  const maps: Array<{ path: string; map: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/experiments/cli-login/exchange") {
      const { code, codeVerifier } = JSON.parse(await readBody(req)) as { code: string; codeVerifier: string };
      if (nextExchangeFailure) {
        const { status, body } = nextExchangeFailure;
        nextExchangeFailure = null;
        res.writeHead(status).end(body);
        return;
      }
      const issued = codes.get(code);
      codes.delete(code);
      const challenge = createHash("sha256").update(String(codeVerifier)).digest("base64url");
      if (!issued || issued.codeChallenge !== challenge) {
        res
          .writeHead(401, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "The login code is unknown, expired or already used.", code: "unauthorized" }));
        return;
      }
      exchanges++;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(issued.keys));
      return;
    }
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const isFlag = req.url === `/api/experiments/experiments/${FAKE_FLAG_KEY}`;
    const url = req.url ?? "";
    const isScreens = url === "/api/experiments/terms" || /^\/api\/experiments\/(experiments\/[^/]+\/)?screens\b/.test(url);
    if (url !== "/api/experiments/whoami" && !isFlag && !isScreens) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers["authorization"] !== `Bearer ${GOOD_KEY}` || req.headers["x-app-id"] !== FAKE_APP_ID) {
      json(401, { error: "Invalid CLI Key" });
      return;
    }
    if (url === "/api/experiments/terms") {
      json(200, { accepted: true, requiredVersion: "1", acceptedVersion: "1", documents: {}, trainingEnabled: null });
      return;
    }
    if (url === "/api/experiments/screens/assets/check") {
      const { hashes } = JSON.parse(await readBody(req)) as { hashes: string[] };
      json(200, { missing: hashes.filter((hash) => !assets.has(hash)) });
      return;
    }
    if (req.method === "PUT" && url.startsWith("/api/experiments/screens/assets/")) {
      await readBody(req);
      const hash = url.slice("/api/experiments/screens/assets/".length);
      json(200, { status: assets.has(hash) ? "exists" : "created" });
      assets.add(hash);
      return;
    }
    if (isScreens) {
      if (req.method !== "POST") {
        json(404, { error: "No Screen Map", code: "no_screen_map" });
        return;
      }
      maps.push({ path: url, map: JSON.parse(await readBody(req)) as Record<string, unknown> });
      json(201, { versionId: `v${maps.length}` });
      return;
    }
    if (isFlag) {
      const patch = req.method === "PATCH" ? (JSON.parse(await readBody(req)) as Record<string, unknown>) : {};
      json(200, { experiment: { ...FLAG_RECORD, ...patch } });
      return;
    }
    json(200, {
      app: { id: FAKE_APP_ID, name: "Test App" },
      organization: { id: "org", name: "Test Org", subdomain: "test-org" },
      actor: { kind: "cli_key", role: "owner" },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    issueLoginCode(codeChallenge, keys) {
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { codeChallenge, keys });
      return code;
    },
    exchanges: () => exchanges,
    failNextExchange(status, body) {
      nextExchangeFailure = { status, body };
    },
    committedMaps: () => maps,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

/** Keeps every line, so a test can read the login URL from it. */
export function recordingUI(): CliUI & { lines: string[] } {
  const lines: string[] = [];
  const keep = (message: string) => {
    lines.push(message);
  };
  return {
    lines,
    intro: keep,
    outro: keep,
    note: keep,
    snippet: keep,
    log: keep,
    error: keep,
    async confirm() {
      return true;
    },
    async select<T>(): Promise<T> {
      throw new Error("select is not expected in this test");
    },
    async text() {
      throw new Error("text is not expected in this test");
    },
    async spinner<T>(_label: string, work: () => Promise<T>) {
      return work();
    },
    async openUrl(url: string) {
      lines.push(url);
    },
  };
}
