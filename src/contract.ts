import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";

/**
 * Connection states reported by the Gateway MCP OAuth store.
 * - `authorized`            credentials exist and are usable
 * - `requires-authorization` the server needs a (re-)sign-in
 * - `pending-authorization`  a sign-in link was issued but not completed
 * - `unauthenticated`        no shared OAuth sign-in is configured for the server
 */
export const ConnectionState = Type.Union([
  Type.Literal("authorized"),
  Type.Literal("requires-authorization"),
  Type.Literal("pending-authorization"),
  Type.Literal("unauthenticated"),
]);

export const ServerConnection = Type.Object({
  serverName: Type.String({ minLength: 1 }),
  state: ConnectionState,
});

export const LinkResult = Type.Object({
  status: Type.Union([
    Type.Literal("redirect"),
    Type.Literal("authorized"),
    Type.Literal("expired"),
  ]),
  serverName: Type.String({ minLength: 1 }),
  authorizationUrl: Type.Optional(Type.String({ maxLength: 4096 })),
  redirectUrl: Type.Optional(Type.String({ maxLength: 4096 })),
  usesPublicOrigin: Type.Optional(Type.Boolean()),
});

export const contract = defineFeatureContract({
  pluginId: "oauth-connector",
  operations: {
    /** Read-only: every shared MCP server that exposes a browser sign-in. */
    connections: {
      kind: "query",
      description: "List shared MCP server OAuth connection states.",
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object({
        servers: Type.Array(ServerConnection),
        recheckAfterMs: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
    },
    /** Write: begin an operator sign-in and return the authorization link. */
    start: {
      kind: "action",
      description: "Start an MCP OAuth sign-in and return the authorization link.",
      input: Type.Object({ serverName: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }),
      output: LinkResult,
    },
    /** Write: finish an operator sign-in with the pasted provider callback URL. */
    complete: {
      kind: "action",
      description: "Complete an MCP OAuth sign-in using the provider callback URL.",
      input: Type.Object(
        {
          serverName: Type.String({ minLength: 1, maxLength: 200 }),
          callbackUrl: Type.String({ minLength: 1, maxLength: 8192 }),
        },
        { additionalProperties: false },
      ),
      output: LinkResult,
    },
    /** Write: clear the stored credentials for one server. */
    disconnect: {
      kind: "action",
      description: "Disconnect an MCP server by clearing its stored OAuth credentials.",
      input: Type.Object({ serverName: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }),
      output: Type.Object({
        serverName: Type.String({ minLength: 1 }),
        disconnected: Type.Boolean(),
      }),
    },
  },
  events: {},
});
