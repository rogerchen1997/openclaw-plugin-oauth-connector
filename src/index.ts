import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";
import type { FeatureInput, FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import {
  asRecord,
  formatSetupGuide,
  parseAccounts,
  parseExportLines,
  parseTokenHolders,
  requireEmail,
} from "./core.js";

const execFileAsync = promisify(execFile);

type GogConnectionState = "authorized" | "needs-setup" | "not-authorized";

type GogConnection = { email: string; state: GogConnectionState; tokenStored: boolean };

type GogStatus = {
  clientConfigured: boolean;
  connections: GogConnection[];
  services: string[];
  mcpRegistered: boolean;
  /** Whether the gog CLI was found and is runnable. */
  gogAvailable: boolean;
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
  /** Run a command; returns { stdout, stderr }. Rejects on failure. */
  exec: (file: string, args: string[], options: { timeout: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
  /** Whether a path exists. */
  exists: (path: string) => boolean;
  /** Read a text file. */
  readFile: (path: string) => string;
  /** The current user's home directory. */
  home: () => string;
  /** The current process environment. */
  env: () => NodeJS.ProcessEnv;
};

export const defaultDeps: PluginDeps = {
  exec: (file, args, options) =>
    execFileAsync(file, args, { timeout: options.timeout, env: options.env }) as unknown as Promise<{ stdout: string; stderr: string }>,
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
): Promise<{ stdout: string; stderr: string; failed: boolean }> {
  try {
    const result = await deps.exec(await resolveGogBin(deps), args, {
      timeout: GOG_TIMEOUT_MS,
      env: { ...deps.env(), ...gogEnv(deps) },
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
  name: "OAuth 连接管理",
  description: "在 Control UI 中管理 Google Workspace（gog）的 OAuth 授权状态，并绑定为 OpenClaw MCP server。",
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
          `找不到 gog 命令。安装 gog CLI，或把它放进 PATH（当前解析到：${await resolveGogBin(deps)}）。`,
        );
      }

      const combined = `${credentials.stdout}\n${credentials.stderr}`;
      const clientConfigured = !/no oauth client credentials stored|no credentials stored|not configured/i.test(combined);
      if (!clientConfigured && gogAvailable) {
        diagnostics.push("还没有 OAuth 客户端凭据：执行 gog auth credentials set <client_secret.json>。");
      }

      const holders = parseTokenHolders(list.stdout);
      const accounts = parseAccounts(list.stdout);

      const connections: GogConnection[] = [];
      for (const email of accounts) {
        const tokenStored = holders.has(email);
        connections.push({
          email,
          tokenStored,
          state: tokenStored ? "authorized" : "not-authorized",
        });
      }

      if (gogAvailable && clientConfigured && holders.size === 0) {
        diagnostics.push(
          "读不到已保存的账号：gog 只从进程环境读取 GOG_KEYRING_BACKEND / GOG_KEYRING_PASSWORD。若你的凭据后端不是默认的，在 shell 配置（~/.profile 或 ~/.bashrc）里设置这两个变量。",
        );
      }

      const serviceNames = [...services.stdout.matchAll(/^([a-z][a-z0-9_-]*)\s+/gim)].map((match) => match[1]);
      const servicesForAccount = holders.size > 0 ? serviceNames.filter((name) => name === "gmail") : [];
      const mcpServers = asRecord(asRecord(api.config?.mcp)?.servers);
      const mcpRegistered = Boolean(mcpServers && Object.keys(mcpServers).some((key) => /gog|gmail/i.test(key)));

      return {
        clientConfigured,
        connections,
        services: servicesForAccount,
        mcpRegistered,
        gogAvailable,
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
          throw new Error(
            `Could not start the Google sign-in. ${combined.trim().slice(0, 400) || "The gog CLI returned no authorization URL."}`,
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
          ? `授权的账号与请求的账号不一致：浏览器登录的是 ${mismatch[1]}，而请求的是 ${mismatch[2]}。请用同一个账号重新授权。`
          : combined.trim().slice(0, 1500) || "Sign-in completed.";
        return {
          email,
          authorized: authorized && !mismatch,
          message,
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
