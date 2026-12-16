import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";

const execFileAsync = promisify(execFile);

type GogConnectionState = "authorized" | "needs-setup" | "not-authorized";

type GogConnection = { email: string; state: GogConnectionState; tokenStored: boolean };

type GogStatus = {
  clientConfigured: boolean;
  connections: GogConnection[];
  services: string[];
  mcpRegistered: boolean;
};

const GOG_TIMEOUT_MS = 30_000;
const GOG_BIN_NAME = "gog";

/**
 * Resolve the gog executable without baking in any machine-specific path.
 * Prefer the configured value, then whatever is on PATH.
 */
async function resolveGogBin(configured?: unknown): Promise<string> {
  if (typeof configured === "string" && configured.trim()) return configured.trim();
  try {
    const found = await execFileAsync("which", [GOG_BIN_NAME], { timeout: 5_000 });
    const path = String(found.stdout ?? "").trim();
    if (path) return path;
  } catch {
    // fall through to the bare command name so execFile reports a clear error
  }
  return GOG_BIN_NAME;
}

async function runGog(args: string[], bin?: unknown): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(await resolveGogBin(bin), args, {
      timeout: GOG_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return {
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? failure.message ?? ""),
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function requireEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim() : "";
  if (!email || !email.includes("@")) throw new Error("A valid Google account email is required.");
  return email;
}

/** gog auth list --json returns { accounts: [...] }; plain mode prints one per line. */
function parseAccounts(stdout: string): string[] {
  const accounts = new Set<string>();

  const trimmedAll = stdout.trim();
  if (trimmedAll.startsWith("{")) {
    const parsed = asRecord(JSON.parse(trimmedAll));
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    for (const entry of list) {
      const record = asRecord(entry);
      const email = record?.email ?? record?.account;
      if (typeof email === "string" && email.includes("@")) accounts.add(email.trim());
    }
    if (accounts.size > 0) return [...accounts];
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const json = asRecord(JSON.parse(trimmed));
      const candidate = json?.email ?? json?.account;
      if (typeof candidate === "string" && candidate.includes("@")) {
        accounts.add(candidate.trim());
        continue;
      }
    }
    const match = trimmed.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (match) accounts.add(match[0]);
  }

  return [...accounts];
}

/** Which accounts hold a usable refresh token. */
function parseTokenHolders(stdout: string): Set<string> {
  const holders = new Set<string>();

  const trimmedAll = stdout.trim();
  if (trimmedAll.startsWith("{")) {
    const parsed = asRecord(JSON.parse(trimmedAll));
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    for (const entry of list) {
      const record = asRecord(entry);
      const email = record?.email ?? record?.account;
      if (typeof email !== "string" || !email.includes("@")) continue;
      // gog reports the credential kind in `auth` (e.g. "oauth"). An account
      // listed without one has no usable refresh token.
      const auth = record?.auth;
      const hasToken =
        record?.hasRefreshToken ?? record?.refreshTokenStored ?? (auth === undefined ? true : auth === "oauth");
      if (hasToken) holders.add(email.trim());
    }
    if (list.length > 0) return holders;
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const json = asRecord(JSON.parse(trimmed));
      const email = json?.email ?? json?.account;
      const hasToken = json?.hasRefreshToken ?? json?.refreshTokenStored ?? json?.authorized;
      if (typeof email === "string" && email.includes("@") && hasToken !== false) holders.add(email.trim());
      continue;
    }
    const match = trimmed.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (match) holders.add(match[0]);
  }

  return holders;
}

/**
 * `gog auth setup` prints tab-separated `key<TAB>value` lines. Turn them into a
 * numbered checklist, and add the Cloud Console detail the CLI leaves out.
 */
function formatSetupGuide(raw: string, email: string): string {
  const steps: string[] = [];
  const facts: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-z0-9_]+)\t+(.*)$/i);
    if (!match) {
      if (/^next_\d+$/i.test(trimmed.split(/\s+/)[0] ?? "")) steps.push(trimmed.replace(/^next_\d+\s*/i, ""));
      continue;
    }
    const key = match[1];
    const value = match[2].trim();
    if (/^next_/i.test(key)) steps.push(value);
    else if (key === "services" || key === "apis") facts.push(`${key}: ${value}`);
  }

  const checklist = [
    "在 Google Cloud Console 新建或选中一个项目",
    "APIs & Services → Library → 启用 Gmail API（以及你需要的其它 API）",
    "APIs & Services → OAuth consent screen → External → 填写 App 名称与邮箱",
    "把你的 Google 账号加入 Test users（应用处于 Testing 时否则会被拒）",
    "Credentials → Create Credentials → OAuth client ID → Application type 选 Desktop app",
    "下载 client_secret.json 并放到这台机器上",
    `执行 gog auth credentials set /path/to/client_secret.json`,
    `执行 gog auth add ${email} --services gmail`,
    "回到本页，填写邮箱并点「连接」",
  ];

  const parts: string[] = [];
  if (facts.length > 0) parts.push(facts.join("\n"), "");
  if (steps.length > 0) {
    parts.push(steps.map((step, index) => `${index + 1}. ${step}`).join("\n"), "");
  }
  parts.push("如果上面缺少细节，按以下顺序在控制台操作：", checklist.map((step, index) => `${index + 1}. ${step}`).join("\n"));
  return parts.join("\n");
}

export default defineFeaturePlugin({
  contract,
  name: "OAuth 连接管理",
  description: "在 Control UI 中管理 Google Workspace（gog）的 OAuth 授权状态，并绑定为 OpenClaw MCP server。",
  setup(api) {
    const gogBin = asRecord(api.pluginConfig)?.gogBinPath;

    async function readStatus(): Promise<GogStatus> {
      const [credentials, list, services] = await Promise.all([
        runGog(["auth", "credentials", "list"], gogBin),
        runGog(["auth", "list", "--json"], gogBin),
        runGog(["auth", "services"], gogBin),
      ]);

      const clientConfigured = !/no oauth client credentials stored|no credentials stored|not configured/i.test(
        `${credentials.stdout}\n${credentials.stderr}`,
      );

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

      const serviceNames = [...services.stdout.matchAll(/^([a-z][a-z0-9_-]*)\s+/gim)].map((match) => match[1]);
      const servicesForAccount = holders.size > 0 ? serviceNames.filter((name) => name === "gmail") : [];
      const mcpServers = asRecord(asRecord(api.config?.mcp)?.servers);
      const mcpRegistered = Boolean(mcpServers && Object.keys(mcpServers).some((key) => /gog|gmail/i.test(key)));

      return {
        clientConfigured,
        connections,
        services: servicesForAccount,
        mcpRegistered,
      };
    }

    return {
      async status(): Promise<GogStatus> {
        return readStatus();
      },

      async "setup-guide"(input): Promise<{ email: string; guide: string }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "setup", email], gogBin);
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        return {
          email,
          guide: formatSetupGuide(combined, email),
        };
      },

      async start(input): Promise<{ email: string; authorizationUrl: string; remoteStep: boolean }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "add", email, "--services", "gmail", "--remote", "--step", "1"], gogBin);
        const combined = `${result.stdout}\n${result.stderr}`;
        const urlMatch = combined.match(/https:\/\/[^\s"']+/);
        if (!urlMatch) {
          throw new Error(
            `Could not start the Google sign-in. ${combined.trim().slice(0, 400) || "The gog CLI returned no authorization URL."}`,
          );
        }
        return { email, authorizationUrl: urlMatch[0], remoteStep: true };
      },

      async complete(input): Promise<{ email: string; authorized: boolean; message: string }> {
        const email = requireEmail(input.email);
        const authUrl = input.authUrl.trim();
        if (!authUrl) throw new Error("Paste the complete Google callback URL to finish the sign-in.");
        const result = await runGog(["auth", "add", email, "--services", "gmail", "--remote", "--step", "2", "--auth-url", authUrl], gogBin);
        const combined = `${result.stdout}\n${result.stderr}`;
        const failed = /error|invalid|failed|expired/i.test(combined) && !/success|saved|stored|authorized/i.test(combined);
        return {
          email,
          authorized: !failed,
          message: combined.trim().slice(0, 1500) || "Sign-in completed.",
        };
      },

      async disconnect(input): Promise<{ email: string; disconnected: boolean }> {
        const email = requireEmail(input.email);
        const result = await runGog(["auth", "remove", email], gogBin);
        const combined = `${result.stdout}\n${result.stderr}`;
        const failed = /\berror\b/i.test(combined);
        return { email, disconnected: !failed };
      },
    };
  },
});
