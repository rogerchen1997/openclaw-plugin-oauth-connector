import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";

/**
 * Connection states for a gog (Google Workspace CLI) account.
 * - `authorized`   a refresh token is stored and usable
 * - `needs-setup`  no OAuth client credentials are stored yet
 * - `not-authorized` credentials exist but this account has no token
 */
export const GogConnectionState = Type.Union([
  Type.Literal("authorized"),
  Type.Literal("needs-setup"),
  Type.Literal("not-authorized"),
]);

export const GogConnection = Type.Object({
  email: Type.String({ maxLength: 320 }),
  state: GogConnectionState,
  /** Refresh-token presence only. Never the token itself. */
  tokenStored: Type.Boolean(),
  /** Services the stored token covers, e.g. ["gmail"]. */
  services: Type.Array(Type.String({ maxLength: 64 })),
  /** OAuth scopes granted to the stored token. */
  scopes: Type.Array(Type.String({ maxLength: 512 })),
});

export const GogStatus = Type.Object({
  /** Whether an OAuth client (client_secret.json) is stored for gog. */
  clientConfigured: Type.Boolean(),
  connections: Type.Array(GogConnection),
  /** Services the stored token covers, e.g. ["gmail"]. */
  services: Type.Array(Type.String({ maxLength: 64 })),
  /** True when the gog MCP server is registered in mcp.servers. */
  mcpRegistered: Type.Boolean(),
  /** Whether the gog CLI was found and is runnable. */
  gogAvailable: Type.Boolean(),
  /** Whether Gmail is available for the authorized account(s). */
  gmailAvailable: Type.Boolean(),
  /** Actionable hints when something is missing or unreadable. */
  diagnostics: Type.Array(Type.String({ maxLength: 1000 })),
});

export const contract = defineFeatureContract({
  pluginId: "oauth-connector",
  operations: {
    /** Read-only: gog client/credential/account status. */
    status: {
      kind: "query",
      description: "Report gog OAuth client, stored account, Gmail availability, and MCP registration status.",
      input: Type.Object({}, { additionalProperties: false }),
      output: GogStatus,
    },
    /** Read-only: the Google Cloud setup guide for a missing OAuth client. */
    "setup-guide": {
      kind: "query",
      description: "Get the Google Cloud Console steps needed to create an OAuth client.",
      input: Type.Object(
        { email: Type.String({ minLength: 3, maxLength: 320 }) },
        { additionalProperties: false },
      ),
      output: Type.Object({
        email: Type.String({ maxLength: 320 }),
        guide: Type.String({ maxLength: 12000 }),
      }),
    },
    /** Write: begin a gog sign-in and return the provider authorization URL. */
    start: {
      kind: "action",
      description: "Start a gog Google sign-in and return the authorization URL for the operator to open.",
      input: Type.Object(
        { email: Type.String({ minLength: 3, maxLength: 320 }) },
        { additionalProperties: false },
      ),
      output: Type.Object({
        email: Type.String({ maxLength: 320 }),
        authorizationUrl: Type.String({ maxLength: 4096 }),
        /** True when the URL cannot be opened on the Gateway host itself. */
        remoteStep: Type.Boolean(),
        /** `redirect` = a link was issued; `authorized` = already connected; `expired` = retry. */
        status: Type.Union([
          Type.Literal("redirect"),
          Type.Literal("authorized"),
          Type.Literal("expired"),
        ]),
      }),
    },
    /** Write: finish a gog sign-in with the pasted provider callback URL. */
    complete: {
      kind: "action",
      description: "Finish a gog Google sign-in by exchanging the pasted callback URL for a refresh token.",
      input: Type.Object(
        {
          email: Type.String({ minLength: 3, maxLength: 320 }),
          authUrl: Type.String({ minLength: 1, maxLength: 8192 }),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({
        email: Type.String({ maxLength: 320 }),
        authorized: Type.Boolean(),
        message: Type.String({ maxLength: 2000 }),
      }),
    },
    /** Write: store an OAuth client from pasted client_secret.json contents. */
    "set-credentials": {
      kind: "action",
      description: "Store an OAuth client from the pasted contents of client_secret.json.",
      input: Type.Object(
        { clientSecretJson: Type.String({ minLength: 2, maxLength: 65536 }) },
        { additionalProperties: false },
      ),
      output: Type.Object({
        stored: Type.Boolean(),
        /** Client id of the stored credential. Never the secret itself. */
        clientId: Type.String({ maxLength: 320 }),
        /** Actionable message; the translated reason when it failed. */
        message: Type.String({ maxLength: 2000 }),
      }),
    },
    /** Write: register the gog Gmail tools as an OpenClaw MCP server. */
    "register-mcp": {
      kind: "action",
      description: "Register the gog Gmail tools as an OpenClaw MCP server.",
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object({
        registered: Type.Boolean(),
        /** Server name used, e.g. "gog-gmail". */
        serverName: Type.String({ maxLength: 64 }),
        /** Actionable message; the translated reason when it failed. */
        message: Type.String({ maxLength: 2000 }),
      }),
    },
    /** Write: remove the stored refresh token for one account. */
    disconnect: {
      kind: "action",
      description: "Remove the stored gog refresh token for an account.",
      input: Type.Object({ email: Type.String({ minLength: 3, maxLength: 320 }) }, { additionalProperties: false }),
      output: Type.Object({
        email: Type.String({ maxLength: 320 }),
        disconnected: Type.Boolean(),
      }),
    },
  },
  events: {},
});
