import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import pc from "picocolors";
import type { CliUI } from "../ui/contract";
import { APP_ID_ENV, BASE_URL, PUBLISHABLE_KEY_ENV } from "../../config";
import { readAppEnv, type AppEnv } from "../domain/app-env";
import { addAppId, findConfigPath, loadConfig, type ProjectConfig } from "../domain/config";
import {
  appLabel,
  saveCredentials,
  storedAppLabel,
  unreadableCredentialApps,
  type AppNames,
} from "../domain/credentials";
import {
  exchangeLoginCode,
  getWhoAmI,
  LoginExchangeError,
  type LoginKeys,
} from "../domain/dashboard";
import { resolveCliCommand } from "../domain/resolve-cli";
import { createJsonEmitter } from "../util/json-output";

function matchesState(received: string | null, expected: string): boolean {
  if (received === null) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** lucide `circle-check` and `triangle-alert`, as the dashboard's /cli-login uses. */
const CALLBACK_ICONS = {
  success:
    '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  error:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
};

/**
 * The page the browser lands on after /cli-login, styled after the dashboard's own.
 * Nothing from the callback query is ever rendered.
 */
function renderCallbackPage(
  tone: "success" | "error",
  title: string,
  message: string
): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Detour Experiments CLI login</title>
<style>
  :root {
    color-scheme: dark;
    --background: #0f1533;
    --foreground: #f3f3f5;
    --muted-foreground: #c2c2c4;
    --border: #2a3457;
    --success: #6bdb7d;
    --destructive: #ffa3a1;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 24px;
    background: var(--background);
    color: var(--foreground);
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    width: 100%;
    max-width: 36rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 24px;
  }
  h1 { margin: 0; font-size: 1.5rem; line-height: 2rem; font-weight: 700; }
  .alert {
    width: 100%;
    display: grid;
    grid-template-columns: 16px 1fr;
    column-gap: 12px;
    align-items: start;
    padding: 12px 16px;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--background);
    font-size: 0.875rem;
    line-height: 1.625;
  }
  .alert svg { width: 16px; height: 16px; margin-top: 3px; }
  .alert p { margin: 0; color: var(--muted-foreground); }
  .success svg { color: var(--success); }
  .error {
    background: color-mix(in oklab, var(--destructive) 15%, transparent);
    border-color: color-mix(in oklab, var(--destructive) 25%, transparent);
  }
  .error svg, .error p { color: var(--destructive); }
</style>
</head>
<body>
<main>
  <h1>${title}</h1>
  <div class="alert ${tone}" role="alert">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CALLBACK_ICONS[tone]}</svg>
    <p>${message}</p>
  </div>
</main>
</body>
</html>`;
}

/** The callback URL holds the login code, so the page must not be cached or sent as a referrer. */
const CALLBACK_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

/** What a person does on /cli-login; "Authorize CLI" is the label of that page's submit button. */
const LOGIN_PAGE_STEPS = 'sign in, choose the App and click "Authorize CLI"';

const LOGIN_WAIT = "The CLI waits up to 5 minutes for that.";

type LoginOpts = {
  yes?: boolean;
  json?: boolean;
  /** /cli-login refuses a privileged port, so the browser would never come back from one. */
  port?: number;
  /** The global `--config`; otherwise the nearest config, if any, is checked against the App. */
  configPath?: string | undefined;
  /** Never write the App into a config. `init` sets it: the nearest config then is not the one it writes. */
  leaveConfig?: boolean;
};

type LoginResult = {
  appId: string;
  credentialsPath: string;
};

/** The config login reports against and may add the App to, if there is one. */
function findConfig(cwd: string, configPath: string | undefined): ProjectConfig | null {
  if (!configPath && !findConfigPath(cwd)) return null;
  try {
    return loadConfig({ cwd, configPath });
  } catch {
    return null;
  }
}

/** Adds the App to a config that names none. False when there is no such config or it cannot be written. */
function addAppToConfig(config: ProjectConfig | null, appId: string): boolean {
  if (!config || config.appId) return false;
  try {
    addAppId(config.path, appId);
    return true;
  } catch {
    return false;
  }
}

type FollowUpInput = {
  /** The command prefix from `resolveCliCommand`. */
  cli: string;
  config: ProjectConfig | null;
  appId: string;
  /** `appLabel` of the App logged in to. */
  label: string;
  /** What the app's `.env*` files already set. */
  env: AppEnv;
  /** The Apps whose stored entry this login removed. */
  dropped: string[];
  addedToConfig: boolean;
};

/** The `.env` lines the app still lacks for this App, or all of them when it names another App. */
function envLines({ appId, label, env }: FollowUpInput): string[] {
  const appIdLine = `  ${APP_ID_ENV}=${appId}`;
  const keyLine = `  ${PUBLISHABLE_KEY_ENV}=<the App's Publishable Key, from the dashboard>`;
  if (env.appId && env.appId.value !== appId) {
    return [
      `${env.appId.file} sets ${APP_ID_ENV} to "${storedAppLabel(env.appId.value)}", not App "${label}": the app reports to that App. To use this one, set:`,
      appIdLine,
      keyLine,
    ];
  }
  const missing = [...(env.appId ? [] : [appIdLine]), ...(env.apiKey ? [] : [keyLine])];
  if (missing.length === 0) return [];
  return [
    "The app passes its App and Publishable Key to the provider as `detourConfig`. An Expo app keeps them in .env under the names Detour's SDK uses, and reads them with `process.env` in its own code:",
    ...missing,
  ];
}

/** What the login changed besides the credentials, and what is left to do by hand. */
function followUps(input: FollowUpInput): string[] {
  const { cli, config, appId, label, dropped, addedToConfig } = input;
  const lines: string[] = [];
  const others = dropped.filter((id) => id !== appId);
  if (others.length > 0) {
    lines.push(
      `Removed the stored ${others.length === 1 ? "entry" : "entries"} for ${others.map((id) => `"${id}"`).join(", ")}: ` +
        `written under earlier key names, which are no longer read. Run \`${cli} login\` for each App again.`
    );
  }
  if (config?.appId && config.appId !== appId) {
    const named = storedAppLabel(config.appId);
    lines.push(
      `${config.path} names App "${named}", not "${label}". ` +
        `Commands for that config keep using "${named}"'s credentials; log in to that App, or change its "appId".`
    );
  } else if (config && addedToConfig) {
    lines.push(`Added "appId": "${appId}" to ${config.path}. Remove it again if that is a library config.`);
  } else if (config && !config.appId) {
    lines.push(`If ${config.path} is an app's config, add "appId": "${appId}" to it.`);
  }
  lines.push(...envLines(input));
  return lines;
}

/** Why the login code bought no keys, as one sentence for the terminal and the callback page. */
function exchangeFailure(error: unknown): string {
  if (!(error instanceof LoginExchangeError)) {
    return `The login failed: ${error instanceof Error ? error.message : String(error)}.`;
  }
  switch (error.reason) {
    case "unreachable":
      return `Could not reach the dashboard to finish the login (${error.message}).`;
    case "invalid_response":
      return "The dashboard answered the login without the App's keys.";
    case "refused":
      if (error.status === 401) {
        return "The dashboard did not accept the login code (HTTP 401): it expired, was used already or came from another login.";
      }
      if (error.status === 429) {
        return "Too many logins from this address (HTTP 429). Wait a minute and try again.";
      }
      return endSentence(`The dashboard refused the login (HTTP ${error.status}): ${error.serverMessage ?? "no reason given"}`);
  }
}

function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** The dashboard's error text goes into the callback page, so it must not become markup. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Throws when the dashboard does not accept the key, so a bad key is never stored. */
async function verifiedNames(appId: string, cliApiKey: string, cli: string): Promise<AppNames> {
  const info = await getWhoAmI({ appId, cliApiKey });
  if (info.status === "verified" && info.appId === appId) {
    return {
      ...(info.appName ? { appName: info.appName } : {}),
      ...(info.organization ? { organizationName: info.organization } : {}),
    };
  }
  if (info.status === "unverified") {
    throw new Error(
      `Could not check the CLI Key the dashboard sent (${info.error ?? "no answer"}). Nothing was stored. Run \`${cli} login\` again.`
    );
  }
  throw new Error(
    `The dashboard at ${BASE_URL} did not accept the CLI Key the login sent for App "${appId}". Nothing was stored. Run \`${cli} login\` again.`
  );
}

/**
 * The `state` nonce stops other pages from answering this login. The callback brings a one-time
 * code, never a key, and only this process knows the PKCE verifier that trades it for the keys.
 * So the browser history holds nothing that works, and a login the CLI gave up on mints no key.
 * Keys never appear in the output. `--json` prints the URL instead of opening a browser.
 */
export async function runLoginCommand(
  ui: CliUI,
  cwd: string,
  opts: LoginOpts = {}
): Promise<LoginResult> {
  const json = createJsonEmitter(Boolean(opts.json), ui);
  const cli = resolveCliCommand(cwd);

  if (!json.enabled) {
    ui.intro("detour login — authenticate CLI & MCP");
  }

  const targetPort = opts.port ?? 0;
  if (targetPort !== 0 && (targetPort < 1024 || targetPort > 65535)) {
    throw new Error("--port must be between 1024 and 65535.");
  }

  let server: http.Server | null = null;

  try {
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

    const { cliKey, appId, publishableKey, names } = await new Promise<{
      cliKey: string;
      appId: string;
      publishableKey: string;
      names: AppNames;
    }>(
      (resolve, reject) => {
        let claimed = false;
        const timeoutTimer = setTimeout(() => {
          if (server) server.close();
          reject(
            new Error(
              `Login timed out: no authorization arrived within 5 minutes. Run \`${cli} login\` again and, on the page it opens, ${LOGIN_PAGE_STEPS}.`
            )
          );
        }, 5 * 60 * 1000);
        const finish = () => {
          clearTimeout(timeoutTimer);
          setImmediate(() => {
            if (server) server.close();
          });
        };

        server = http.createServer(async (req, res) => {
          if (!req.url) {
            res.writeHead(400);
            res.end("Bad request");
            return;
          }

          const reqUrl = new URL(req.url, `http://127.0.0.1`);
          if (reqUrl.pathname === "/callback") {
            if (!matchesState(reqUrl.searchParams.get("state"), state)) {
              res.writeHead(400, CALLBACK_HEADERS);
              res.end(
                renderCallbackPage(
                  "error",
                  "Login failed",
                  `This login request did not come from this CLI. Run ${cli} login again.`
                )
              );
              return;
            }

            const code = reqUrl.searchParams.get("code");
            if (!code) {
              res.writeHead(400, CALLBACK_HEADERS);
              res.end(
                renderCallbackPage(
                  "error",
                  "Login failed",
                  `The dashboard did not send the CLI a login code. Run ${cli} login again.`
                )
              );
              return;
            }

            if (claimed) {
              res.writeHead(409, CALLBACK_HEADERS);
              res.end(renderCallbackPage("error", "Login failed", "This CLI login was already answered. Return to your terminal."));
              return;
            }
            claimed = true;

            let keys: LoginKeys;
            try {
              keys = await exchangeLoginCode(code, codeVerifier);
            } catch (error) {
              const failure = exchangeFailure(error);
              res.writeHead(400, CALLBACK_HEADERS);
              res.end(
                renderCallbackPage(
                  "error",
                  "Login failed",
                  `${escapeHtml(failure)} The CLI stored nothing. Run ${cli} login again.`
                )
              );
              finish();
              reject(new Error(`${failure} Nothing was stored. Run \`${cli} login\` again.`));
              return;
            }

            const { cliKey, appId, publishableKey } = keys;
            try {
              const names = await verifiedNames(appId, cliKey, cli);
              res.writeHead(200, CALLBACK_HEADERS);
              res.end(
                renderCallbackPage(
                  "success",
                  "Detour Experiments CLI login",
                  "The Detour Experiments CLI is logged in to your App. You can close this tab and return to your terminal."
                )
              );
              finish();
              resolve({ cliKey, appId, publishableKey, names });
            } catch (error) {
              res.writeHead(400, CALLBACK_HEADERS);
              res.end(
                renderCallbackPage(
                  "error",
                  "Login failed",
                  `The dashboard did not accept the key it sent, so the CLI stored nothing. Run ${cli} login again.`
                )
              );
              finish();
              reject(error);
            }
          } else {
            res.writeHead(404);
            res.end("Not found");
          }
        });

        server.listen(targetPort, "127.0.0.1", async () => {
          const addr = server?.address() as AddressInfo;
          const assignedPort = addr.port;
          const callbackUrl = `http://127.0.0.1:${assignedPort}/callback`;
          const login = new URL(`${BASE_URL}/cli-login`);
          login.searchParams.set("callback", callbackUrl);
          login.searchParams.set("state", state);
          login.searchParams.set("code_challenge", codeChallenge);
          const loginUrl = login.toString();

          if (json.enabled) {
            ui.log(
              `A person has to finish the login in a browser: open this URL, ${LOGIN_PAGE_STEPS}. ${LOGIN_WAIT}\nURL: ${loginUrl}`
            );
          } else {
            ui.log(
              opts.yes
                ? `A person has to finish the login in a browser: open the URL below, ${LOGIN_PAGE_STEPS}. ${LOGIN_WAIT}`
                : `Opening the dashboard login in your browser: ${LOGIN_PAGE_STEPS} there. ${LOGIN_WAIT}`
            );
            try {
              await ui.openUrl(loginUrl);
            } catch (err) {
              ui.note(
                `Could not open a browser: ${err instanceof Error ? err.message : String(err)}. Open this URL yourself:\n${loginUrl}`,
                "Browser Notice"
              );
            }
          }
        });

        server.on("error", (err) => {
          clearTimeout(timeoutTimer);
          reject(err);
        });
      }
    );

    const dropped = unreadableCredentialApps();
    const credentialsPath = saveCredentials(appId, { cliApiKey: cliKey, detourApiKey: publishableKey, ...names });
    const label = appLabel(appId, names);
    const config = findConfig(cwd, opts.configPath);
    const addedToConfig = !opts.leaveConfig && addAppToConfig(config, appId);
    const env = readAppEnv(config && !opts.leaveConfig ? config.dir : cwd);
    const followUp = { cli, config, appId, label, env, dropped, addedToConfig };

    if (!json.enabled) {
      ui.note(followUps(followUp).join("\n"), "Next steps");
      ui.outro(
        `${pc.bold(pc.green(`Logged in to App "${label}".`))}\n` +
          `   ${pc.green("✓")} Saved the CLI Key to ${pc.cyan(credentialsPath)}.`
      );
    }

    json.emit({
      ok: true,
      command: "login",
      appId,
      ...names,
      credentialsPath,
      ...(config && addedToConfig ? { configUpdated: config.path } : {}),
      nextSteps: followUps(followUp),
    });
    return { appId, credentialsPath };
  } catch (err) {
    if (server) (server as http.Server).close();
    throw err;
  }
}
