import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";
import type { FeatureInput, FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import {
  asRecord,
  describeGogFailure,
  formatSetupGuide,
  parseAccountDetails,
  parseClientSecret,
  parseExportLines,
  parseServices,
  requireEmail,
} from "./core.js";

const execFileAsync = promisify(execFile);

type GogConnectionState = "authorized" | "needs-setup" | "not-authorized";

type GogConnection = {
  email: string;
  state: GogConnectionState;
  tokenStored: boolean;
  /** Services the stored token covers, e.g. ["gmail"]. */
  services: string[];
  /** OAuth scopes granted to the stored token. */
  scopes: string[];
};

type GogStatus = {
  clientConfigured: boolean;
  connections: GogConnection[];
  services: string[];
  mcpRegistered: boolean;
  /** Whether the gog CLI was found and is runnable. */
  gogAvailable: boolean;
  /** Whether the Gmail service is available for the authorized account(s). */
  gmailAvailable: boolean;
  /** Actionable hints when something is missing or unreadable. */
  diagnostics: string[];
};

const GOG_TIMEOUT_MS = 30_000;
const GOG_BIN_NAME = "gog";
const CACHE_TTL_MS = 30_000;

/**
 * Cached gog executable path: resolving it forks `which`, so do that once.
 *
 * Keyed by dependency set so a test using a fake gog never sees the real
 * host's cached path (and vice versa).
 */
const gogBinCache = new WeakMap<PluginDeps, { path: string; resolvedAt: number }>();

/** Cached credential-backend environment, re-read occasionally so shell edits are picked up. */
const envCache = new WeakMap<PluginDeps, { values: Record<string, string>; readAt: number }>();

/**
 * Resolve the gog executable without baking in any machine-specific path:
 * PATH first, then the common per-user install locations.
 */
export type PluginDeps = {
  /**
   * Run a command; returns { stdout, stderr }. Rejects on failure.
   *
   * `input` is written to the child's stdin and closed, which is how the
   * OAuth client JSON reaches `gog auth credentials set -`.
   */
  exec: (
    file: string,
    args: string[],
    options: { timeout: number; env?: NodeJS.ProcessEnv; input?: string },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Whether a path exists. */
  exists: (path: string) => boolean;
  /** Read a text file. */
  readFile: (path: string) => string;
  /** The current user's home directory. */
  home: () => string;
  /** The current process environment. */
  env: () => NodeJS.ProcessEnv;
};

/** Run a command, optionally feeding stdin, without throwing on a non-zero exit. */
function spawnWithInput(
  file: string,
  args: string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv; input?: string },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(Object.assign(new Error(`Timed out after ${options.timeout}ms`), { stdout, stderr }));
    }, options.timeout);

    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(error, { stdout, stderr }));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(Object.assign(new Error(`Command exited with code ${code}`), { stdout, stderr }));
      }
    });

    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

export const defaultDeps: PluginDeps = {
  exec: (file, args, options) =>
    options.input === undefined
      ? (execFileAsync(file, args, { timeout: options.timeout, env: options.env }) as unknown as Promise<{ stdout: string; stderr: string }>)
      : spawnWithInput(file, args, options),
  exists: existsSync,
  readFile: (path) => readFileSync(path, "utf8"),
  home: homedir,
  env: () => process.env,
};

export async function resolveGogBin(deps: PluginDeps = defaultDeps): Promise<string> {
  const now = Date.now();
  const cached = gogBinCache.get(deps);
  if (cached && now - cached.resolvedAt < CACHE_TTL_MS) return cached.path;

  let resolved = GOG_BIN_NAME;
  try {
    const found = await deps.exec("which", [GOG_BIN_NAME], { timeout: 5_000 });
    const path = String(found.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
    if (path) resolved = path;
  } catch {
    // fall through to the bare command name so execFile reports a clear error
  }

  if (resolved === GOG_BIN_NAME) {
    const home = deps.home();
    for (const candidate of [join(home, ".local", "bin", GOG_BIN_NAME), join(home, "bin", GOG_BIN_NAME)]) {
      if (deps.exists(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }

  gogBinCache.set(deps, { path: resolved, resolvedAt: now });
  return resolved;
}

/**
 * Discover the gog credential-backend environment.
 *
 * gog only honours `GOG_KEYRING_BACKEND` / `GOG_KEYRING_PASSWORD` through the
 * process environment — its own config file is not consulted for these. A
 * headless Gateway is usually started without a login shell, so those variables
 * are often missing even though the user's interactive shell sets them. Read the
 * usual shell startup files so the plugin behaves the same as the CLI does.
 */
export function discoverGogEnv(deps: PluginDeps = defaultDeps): Record<string, string> {
  const now = Date.now();
  const cached = envCache.get(deps);
  if (cached && now - cached.readAt < CACHE_TTL_MS) return cached.values;

  const values: Record<string, string> = {};
  const home = deps.home();

  for (const source of [
    join(home, ".profile"),
    join(home, ".bash_profile"),
    join(home, ".bashrc"),
    join(home, ".zshrc"),
  ]) {
    if (!deps.exists(source)) continue;
    try {
      Object.assign(values, parseExportLines(deps.readFile(source)));
    } catch {
      // unreadable shell file: keep whatever we already have
    }
  }

  envCache.set(deps, { values, readAt: now });
  return values;
}

export function gogEnv(deps: PluginDeps = defaultDeps): Record<string, string> {
  const discovered = discoverGogEnv(deps);
  const current = deps.env();
  const env: Record<string, string> = {};
  for (const key of ["GOG_KEYRING_BACKEND", "GOG_KEYRING_PASSWORD", "GOG_ACCOUNT"]) {
    const value = current[key] ?? discovered[key];
    if (value) env[key] = value;
  }
  return env;
}

export async function runGog(
  args: string[],
  deps: PluginDeps = defaultDeps,
  input?: string,
): Promise<{ stdout: string; stderr: string; failed: boolean }> {
  try {
    const result = await deps.exec(await resolveGogBin(deps), args, {
      timeout: GOG_TIMEOUT_MS,
      env: { ...deps.env(), ...gogEnv(deps) },
      ...(input === undefined ? {} : { input }),
    });
    return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? ""), failed: false };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return {
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? failure.message ?? ""),
      failed: true,
    };
  }
}

/** Resolve the openclaw CLI the same way gog is resolved: PATH first. */
export async function resolveOpenClawBin(deps: PluginDeps = defaultDeps): Promise<string> {
  try {
    const found = await deps.exec("which", ["openclaw"], { timeout: 5_000 });
    const path = String(found.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
    if (path) return path;
  } catch {
    // fall through to the bare command name
  }
  return "openclaw";
}

/**
 * Run an `openclaw` subcommand.
 *
 * Used for `mcp add`, which is the only way this plugin can write the MCP
 * server definition: `api.config` is read-only to plugins.
 */
export async function runOpenClaw(
  args: string[],
  deps: PluginDeps = defaultDeps,
): Promise<{ stdout: string; stderr: string; failed: boolean }> {
  try {
    const result = await deps.exec(await resolveOpenClawBin(deps), args, {
      timeout: GOG_TIMEOUT_MS,
      env: deps.env(),
    });
    return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? ""), failed: false };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return {
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? failure.message ?? ""),
      failed: true,
    };
  }
}

export default defineFeaturePlugin({
  contract,
  name: "Gmail Connection",
  description:
    "Manage Google Workspace (gog) OAuth authorization for Gmail, and bind it as an OpenClaw MCP server.",
  setup(api) {
    return createHandlers(api, defaultDeps);
  },
});

/**
 * Build the operation handlers.
 *
 * Exported so tests can drive the full flow with a fake gog CLI instead of
 * the real one; `deps` controls every side effect (exec, fs, env).
 */
export function createHandlers(
  api: { config?: { mcp?: { servers?: Record<string, unknown> } } },
  deps: PluginDeps = defaultDeps,
) {
  {
    async function readStatus(): Promise<GogStatus> {
      const [credentials, list, services] = await Promise.all([
        runGog(["auth", "credentials", "list"], deps),
        runGog(["auth", "list", "--json"], deps),
        runGog(["auth", "services"], deps),
      ]);

      const diagnostics: string[] = [];

      const gogAvailable = !list.failed && !/not found|no such file/i.test(list.stderr);
      if (!gogAvailable) {
        diagnostics.push(
          `The gog command was not found. Install the gog CLI or put it on PATH (currently resolved to: ${await resolveGogBin(deps)}).`,
        );
      }

      const combined = `${credentials.stdout}\n${credentials.stderr}`;
      const clientConfigured = !/no oauth client credentials stored|no credentials stored|not configured/i.test(combined);
      if (!clientConfigured && gogAvailable) {
        diagnostics.push(
          "No OAuth client credentials are stored yet. Run: gog auth credentials set /path/to/client_secret.json",
        );
      }

      const accounts = parseAccountDetails(list.stdout);
      const holders = accounts.filter((account) => account.tokenStored);

      const connections: GogConnection[] = [];
      for (const account of accounts) {
        connections.push({
          email: account.email,
          tokenStored: account.tokenStored,
          state: account.tokenStored ? "authorized" : "not-authorized",
          services: account.services,
          scopes: account.scopes,
        });
      }

      if (gogAvailable && clientConfigured && holders.length === 0) {
        diagnostics.push(
          "No stored accounts could be read. gog only reads GOG_KEYRING_BACKEND / GOG_KEYRING_PASSWORD from the process environment. If your credential backend is not the default one, set both variables in your shell profile (~/.profile or ~/.bashrc).",
        );
      }

      const serviceNames = parseServices(services.stdout);
      const gmailAvailable =
        holders.length > 0 &&
        (serviceNames.includes("gmail") ||
          holders.some((account) => account.services.some((service) => service.toLowerCase() === "gmail")));

      if (gogAvailable && clientConfigured && holders.length > 0 && !gmailAvailable) {
        diagnostics.push(
          "The account is authorized, but the Gmail service is not enabled for it. Re-authorize with: gog auth add <email> --services gmail",
        );
      }

      const mcpServers = asRecord(asRecord(api.config?.mcp)?.servers);
      const mcpRegistered = Boolean(mcpServers && Object.keys(mcpServers).some((key) => /gog|gmail/i.test(key)));

      if (gogAvailable && clientConfigured && holders.length > 0 && !mcpRegistered) {
        diagnostics.push(
          'Not registered as an MCP server yet. Add it with: openclaw mcp set gog-gmail \'{"command":"gog","args":["mcp","--allow-tool","gmail.*","--gmail-no-send"]}\'',
        );
      }

      return {
        clientConfigured,
        connections,
        services: serviceNames,
        mcpRegistered,
        gogAvailable,
        gmailAvailable,
        diagnostics,
      };
    }

    return {
      async status(): Promise<GogStatus> {
        return readStatus();
      },

      async "setup-guide"(input: FeatureInput<typeof contract, "setup-guide">): Promise<{ email: string; guide: string }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "setup", email], deps);
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        return {
          email,
          guide: formatSetupGuide(combined, email),
        };
      },

      async start(input: FeatureInput<typeof contract, "start">): Promise<{ email: string; authorizationUrl: string; remoteStep: boolean; status: "redirect" | "authorized" | "expired" }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "add", email, "--services", "gmail", "--remote", "--step", "1"], deps);
        const combined = `${result.stdout}\n${result.stderr}`;
        const urlMatch = combined.match(/https:\/\/[^\s"']+/);
        if (!urlMatch) {
          const hint = describeGogFailure(combined);
          throw new Error(
            hint ?? `Could not start the Google sign-in. ${combined.trim().slice(0, 400) || "The gog CLI returned no authorization URL."}`,
          );
        }
        return { email, authorizationUrl: urlMatch[0], remoteStep: true, status: "redirect" };
      },

      async complete(input: FeatureInput<typeof contract, "complete">): Promise<{ email: string; authorized: boolean; message: string }> {
        const email = requireEmail(input.email);
        const authUrl = input.authUrl.trim();
        if (!authUrl) throw new Error("Paste the complete Google callback URL to finish the sign-in.");
        const result = await runGog(
          ["auth", "add", email, "--services", "gmail", "--remote", "--step", "2", "--auth-url", authUrl],
          deps,
        );
        const combined = `${result.stdout}\n${result.stderr}`;
        // Judge by the success markers gog actually prints, not by the absence of
        // error words: gog reports failures as "manual auth state missing",
        // "missing state in redirect URL" and "no code found in URL", none of
        // which contain "error"/"invalid"/"failed"/"expired".
        const authorized = /email[\t\s]|authorized|saved|stored|success/i.test(combined);
        // gog refuses the exchange when the browser signed in as a different
        // account than the one being authorized ("authorized as X, expected Y").
        const mismatch = combined.match(/authorized as ([^,\s]+), expected ([^\s]+)/i);
        const message = mismatch
          ? `The signed-in account does not match the requested account: the browser signed in as ${mismatch[1]}, but ${mismatch[2]} was requested. Authorize with the same account and try again.`
          : (describeGogFailure(combined) ?? combined.trim().slice(0, 1500) ?? "Sign-in completed.");
        return {
          email,
          authorized: authorized && !mismatch,
          message,
        };
      },

      async "set-credentials"(
        input: FeatureInput<typeof contract, "set-credentials">,
      ): Promise<{ stored: boolean; clientId: string; message: string }> {
        const check = parseClientSecret(input.clientSecretJson);
        if (!check.ok) return { stored: false, clientId: "", message: check.error };

        // gog reads the credential from stdin with `-`, so the operator never
        // has to copy the downloaded file onto the Gateway host.
        const result = await runGog(["auth", "credentials", "set", "-"], deps, input.clientSecretJson);
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        if (result.failed) {
          return {
            stored: false,
            clientId: check.clientId,
            message: describeGogFailure(combined) ?? combined.slice(0, 1500) ?? "gog could not store the credential.",
          };
        }
        return {
          stored: true,
          clientId: check.clientId,
          message: "OAuth client stored. Next: connect your Google account.",
        };
      },

      async "register-mcp"(): Promise<{ registered: boolean; serverName: string; message: string }> {
        const serverName = "gog-gmail";
        const gogBin = await resolveGogBin(deps);
        // `--no-probe` is required: the probe is offline-only and this runs while
        // the Gateway is up. `add` still writes the server definition.
        const result = await runOpenClaw(
          [
            "mcp", "add", serverName,
            "--command", gogBin,
            "--arg", "mcp",
            "--arg", "--allow-tool",
            "--arg", "gmail.*",
            "--arg", "--gmail-no-send",
            "--no-probe",
          ],
          deps,
        );
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        if (result.failed) {
          return {
            registered: false,
            serverName,
            message: combined.slice(0, 1500) || "openclaw mcp add failed.",
          };
        }
        return {
          registered: true,
          serverName,
          message: `Registered as the "${serverName}" MCP server. The Gmail tools are ready to use.`,
        };
      },

      async disconnect(input: FeatureInput<typeof contract, "disconnect">): Promise<{ email: string; disconnected: boolean }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "remove", email], deps);
        const combined = `${result.stdout}\n${result.stderr}`;
        const failed = /\berror\b/i.test(combined);
        return { email, disconnected: !failed };
      },
    };
  }
}
