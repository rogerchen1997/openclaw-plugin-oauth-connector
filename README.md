# Gmail Connection (oauth-connector)

Connect a Google account so its Gmail can be used through OpenClaw. The plugin
is a Control UI page for managing the Google OAuth authorization of the
`gog` (Google Workspace CLI) account, and for exposing it to OpenClaw as an MCP
server.

## Features

- Shows whether the OAuth client credentials are configured, which accounts are
  authorized, and which services and scopes each token covers
- Generates the Google authorization link in one click (it never appears in the
  model conversation)
- Finishes the sign-in by pasting the browser callback URL — **no public
  hostname required**
- Disconnect an account (removes the locally stored refresh token)
- Shows the exact command to run when something is missing
- Uses the Gmail logo for the sidebar entry and side-panel tab — see
  [NOTICE](NOTICE) for the trademark attribution

## Requirements

- The `gog` Google Workspace CLI on `PATH`
- A Google Cloud project with the Gmail API enabled and an OAuth client
- Google OAuth authorization for the account(s) you want to connect

## Install

```bash
openclaw plugins install @rogerchen1997/oauth-connector --accept-capabilities
```

> Use the `@owner/name` form — the bare `oauth-connector@latest` spec does not
> resolve on the ClawHub registry.

## First run

1. Create a project in Google Cloud Console and enable the Gmail API
2. Configure the OAuth consent screen (External + add your account to Test users)
3. Create a **Desktop app** OAuth client and download `client_secret.json`
4. Run `gog auth credentials set /path/to/client_secret.json`
5. Open the Gmail Connection panel, enter the email address, click **Connect**,
   approve in the browser, then paste the callback URL back

## Why the callback URL has to be pasted back

Google registers the OAuth redirect URI as `http://localhost:<port>`. When you
complete the authorization on a phone or laptop, the browser redirects to
**your own device's** localhost, not to the machine running OpenClaw. Copy the
full URL from the address bar and paste it into the panel — the CLI then
exchanges the authorization code for a refresh token.

The port is chosen by `gog` per authorization attempt (for example
`http://127.0.0.1:40415/oauth2/callback`), so it differs between runs. Copy the
whole URL; do not retype it.

## Use as an MCP server

```bash
openclaw mcp set gog-gmail '{
  "command": "gog",
  "args": ["mcp", "--allow-tool", "gmail.*", "--gmail-no-send"]
}'
```

This exposes six tools: `gmail_search`, `gmail_get_message`,
`gmail_get_thread`, `gmail_get_draft`, `gmail_list_drafts`, `gmail_list_labels`.

The panel surfaces this status directly and tells you the exact command to run
when the server is not registered yet.

## Credential backend

`gog` reads `GOG_KEYRING_BACKEND` / `GOG_KEYRING_PASSWORD` from the process
environment; its own config file is not consulted for these. A headless
Gateway often starts without a login shell, so those variables can be missing
even though your interactive shell sets them.

The plugin reads `~/.profile`, `~/.bash_profile`, `~/.bashrc` and `~/.zshrc`
and forwards any `GOG_*` variables it finds, so it behaves the same as the CLI
does. If the panel reports that no stored accounts could be read, set both
variables in your shell profile.

## Security

- Reading the status requires `operator.read`
- Starting authorization, finishing the binding, and disconnecting require
  `operator.write`
- The authorization link only ever appears in the panel, never in the model
  conversation
- This plugin **holds no tokens**; it only calls the `gog` CLI and renders the
  result

## Development

```bash
npm run build      # compile TypeScript and build the Control UI
npm test           # run the test suite
npm run validate   # validate the plugin manifest and Control UI assets
```

Tests cover the pure helpers (`src/core.ts`), the operation handlers against a
fake `gog` CLI (`test/plugin.test.ts`), the Control UI page mounted in a DOM
(`test/control-ui.test.ts`), and release guards (`test/package.test.ts`).

The plugin's `createHandlers(api, deps)` accepts replaceable `deps`
(exec / fs / env / home), so the tests never call the real `gog` and never
touch the host environment.

Maintainer notes (release and publishing workflow) are in
[DEVELOPING.md](DEVELOPING.md).
