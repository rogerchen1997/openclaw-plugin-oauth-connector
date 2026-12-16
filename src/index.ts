import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";

type ConnectionState = "authorized" | "requires-authorization" | "pending-authorization" | "unauthenticated";

type LinkStatus = "redirect" | "authorized" | "expired";

type LinkPayload = {
  status: LinkStatus;
  serverName: string;
  authorizationUrl?: string;
  redirectUrl?: string;
  usesPublicOrigin?: boolean;
};

type StatusPayload = {
  servers: Array<{ serverName: string; state: ConnectionState }>;
  recheckAfterMs?: number;
};

const CONNECTION_STATES: readonly ConnectionState[] = [
  "authorized",
  "requires-authorization",
  "pending-authorization",
  "unauthenticated",
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function requireServerName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new Error("A server name is required.");
  return name;
}

function asConnectionState(value: unknown): ConnectionState | undefined {
  return typeof value === "string" && (CONNECTION_STATES as readonly string[]).includes(value)
    ? (value as ConnectionState)
    : undefined;
}

/** Mirrors the Gateway's operator MCP OAuth store key: `<sanitized name>-<sha256 prefix>`. */
function operatorStoreKey(serverName: string, serverUrl: string): string {
  const sanitized = serverName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const digest = createHash("sha256").update(`${serverName}\0${serverUrl}`).digest("hex").slice(0, 16);
  return `${sanitized}-${digest}`;
}

type OAuthServer = { serverName: string; url: string };

/**
 * Collect every MCP server that exposes a shared OAuth sign-in.
 *
 * `mcp.authStatus` only walks operator-configured `mcp.servers`, so plugin-declared
 * servers (for example the composio-gmail bundle) are invisible to it. The Gateway
 * resolves plugin declarations through its plugin metadata instead, so the plugin
 * reads those manifests directly and mirrors the same set.
 */
function collectOAuthServers(apiConfig: unknown): OAuthServer[] {
  const found = new Map<string, OAuthServer>();

  const config = asRecord(apiConfig);
  const servers = asRecord(asRecord(config?.mcp)?.servers);
  for (const [serverName, raw] of Object.entries(servers ?? {})) {
    const record = asRecord(raw);
    const url = typeof record?.url === "string" ? record.url : undefined;
    const auth = record?.auth;
    const oauth = asRecord(record?.oauth);
    if (url && (auth === "oauth" || oauth !== undefined)) {
      found.set(serverName, { serverName, url });
    }
  }

  const extensionsDir = "/home/haoxichen/.openclaw/extensions";
  if (existsSync(extensionsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(extensionsDir);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const manifestPath = join(extensionsDir, entry, "openclaw.plugin.json");
      if (!existsSync(manifestPath)) continue;
      let manifest: Record<string, unknown> = {};
      try {
        manifest = asRecord(JSON.parse(readFileSync(manifestPath, "utf8"))) ?? {};
      } catch {
        continue;
      }
      const declared = asRecord(manifest.mcpServers);
      for (const [serverName, raw] of Object.entries(declared ?? {})) {
        const record = asRecord(raw);
        const url = typeof record?.url === "string" ? record.url : undefined;
        if (!url) continue;
        if (record?.auth !== "oauth") continue;
        if (record?.enabled === false) continue;
        found.set(serverName, { serverName, url });
      }
    }
  }

  return [...found.values()];
}

/**
 * Read the shared credential store to tell "signed in" from "needs a sign-in".
 * The Gateway keeps these rows in its own SQLite state database; this is a
 * read-only projection of the `credentialState` field.
 */
function readStoredState(storeKey: string): ConnectionState | undefined {
  const dbPath = "/home/haoxichen/.openclaw/state/openclaw.sqlite";
  if (!existsSync(dbPath)) return undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    const raw = execFileSync(
      "sqlite3",
      [dbPath, `SELECT store_json FROM mcp_oauth_stores WHERE store_key = '${storeKey.replace(/'/g, "''")}';`],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    if (!raw) return undefined;
    const record = asRecord(JSON.parse(raw));
    const state = record?.credentialState;
    if (state === "authorized" || state === "authorized_pending_reauth") return "authorized";
    if (state === "pending_authorization") return "pending-authorization";
    if (state === "uninitialized") return "requires-authorization";
    return undefined;
  } catch {
    return undefined;
  }
}

export default defineFeaturePlugin({
  contract,
  name: "OAuth 连接管理",
  description: "在 Control UI 中查看、绑定和断开 MCP server 的共享 OAuth 账号连接。",
  setup(api) {
    async function callGateway<T>(method: string, params: Record<string, unknown>): Promise<T> {
      const result = await api.runtime.gateway.request(method, params);
      return result as T;
    }

    function normalizeLink(payload: unknown, serverName: string): LinkPayload {
      const record = asRecord(payload);
      const status = record?.status;
      if (status !== "redirect" && status !== "authorized" && status !== "expired") {
        throw new Error("The Gateway returned an unexpected sign-in response.");
      }
      return {
        status,
        serverName,
        authorizationUrl: typeof record?.authorizationUrl === "string" ? record.authorizationUrl : undefined,
        redirectUrl: typeof record?.redirectUrl === "string" ? record.redirectUrl : undefined,
        usesPublicOrigin: typeof record?.usesPublicOrigin === "boolean" ? record.usesPublicOrigin : undefined,
      };
    }

    return {
      async connections(): Promise<StatusPayload> {
        const servers = collectOAuthServers(api.config);

        // Operator-configured servers report their own state through the Gateway.
        let reported = new Map<string, ConnectionState>();
        try {
          const payload = await callGateway<StatusPayload>("mcp.authStatus", {});
          for (const entry of payload?.servers ?? []) {
            const state = asConnectionState(entry.state);
            if (state) reported.set(entry.serverName, state);
          }
        } catch {
          // The Gateway may not expose the method on this host; fall back to the store.
        }

        const results: Array<{ serverName: string; state: ConnectionState }> = [];
        for (const server of servers) {
          const reportedState = reported.get(server.serverName);
          if (reportedState) {
            results.push({ serverName: server.serverName, state: reportedState });
            continue;
          }
          const stored = readStoredState(operatorStoreKey(server.serverName, server.url));
          results.push({
            serverName: server.serverName,
            state: stored ?? "requires-authorization",
          });
        }

        return { servers: results };
      },

      async start(input): Promise<LinkPayload> {
        const serverName = requireServerName(input.serverName);
        const payload = await callGateway<unknown>("mcp.authLogin", { serverName });
        return normalizeLink(payload, serverName);
      },

      async complete(input): Promise<LinkPayload> {
        const serverName = requireServerName(input.serverName);
        const callbackUrl = input.callbackUrl.trim();
        if (!callbackUrl) throw new Error("Paste the provider callback URL to finish the sign-in.");
        const payload = await callGateway<unknown>("mcp.authLogin", { serverName, callbackUrl });
        return normalizeLink(payload, serverName);
      },

      async disconnect(input): Promise<{ serverName: string; disconnected: boolean }> {
        const serverName = requireServerName(input.serverName);
        await callGateway<unknown>("mcp.authLogout", { serverName });
        return { serverName, disconnected: true };
      },
    };
  },
});
