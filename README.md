# Gmail Connection (oauth-connector)

Manage Google Workspace OAuth authorization for **Gmail** from the OpenClaw
Control UI, and check whether it is wired up as an OpenClaw MCP server.

## Where the code lives (as of 2026-12-18)

The source of truth is **`~/.openclaw/workspace-coding-agent/oauth-connector/`**
(this directory).

The Gateway still loads the global plugin from `~/.openclaw/extensions/oauth-connector/`,
so that side keeps a thin shell (`openclaw.plugin.json` + `package.json` +
`README.md` + `dist/`).

After changing the code you must sync the build output, otherwise the Gateway
keeps running the old code:

```bash
npm run build                # tsc + plugins build + clean stale bundles
./scripts/sync-runtime.sh     # build, then sync to ~/.openclaw/extensions/oauth-connector/
openclaw plugins reload oauth-connector
```

To sync existing `dist/` without rebuilding: `./scripts/sync-runtime.sh --no-build`.

> Note: `openclaw plugins reload` works while the Gateway is running, but
> `openclaw mcp probe/doctor` needs **exclusive** state ownership and is
> rejected while the Gateway is up (E-087/E-088).

## Why not composio

`gog` (the Google Workspace CLI) talks to the Google APIs directly:

- Authorization jumps straight to Google — no third-party interstitial login
  page plus a separate "connect" page
- Refresh tokens live in the local **GNOME Keyring**, never on disk in the clear
- `gog mcp` runs as a **stdio MCP server** out of the box, and `--gmail-no-send`
  structurally blocks sending mail

## Features

- Shows whether the OAuth client credentials are configured, which accounts are
  authorized, and which services/scopes each token covers
- One click generates the authorization link (it never appears in the conversation log)
- Paste the browser callback URL to finish — **no public hostname required**
- Disconnect (deletes the locally stored refresh token)
- Points at the exact command to run when something is missing
- The Gmail logo (`assets/icon.svg`) is used for the sidebar entry and the
  side-panel tab — see [NOTICE](NOTICE) for the trademark attribution

## Why the callback URL has to be pasted back

Google registers the OAuth redirect URI as `http://localhost:<port>`. When you
complete the authorization on a phone or laptop, the browser redirects to
**your own device's** localhost, not to the machine running OpenClaw. Copy the
full URL from the address bar and paste it into the panel — the CLI then
exchanges the authorization code for a refresh token.

The port is chosen by `gog` per authorization attempt (for example
`http://127.0.0.1:40415/oauth2/callback`), so it differs between runs. Copy the
whole URL; do not retype it.

## First run

1. Create a project in Google Cloud Console and enable the Gmail API
2. Configure the OAuth consent screen (External + add your own account to Test users)
3. Create a **Desktop app** OAuth client and download `client_secret.json`
4. Run `gog auth credentials set /path/to/client_secret.json`
5. Back on the panel, enter the email address → click **Connect** → approve in
   the browser → paste the callback URL

## Use as an MCP server

```bash
openclaw mcp set gog-gmail '{
  "command": "gog",
  "args": ["mcp", "--allow-tool", "gmail.*", "--gmail-no-send"]
}'
```

This exposes six tools: `gmail_search`, `gmail_get_message`,
`gmail_get_thread`, `gmail_get_draft`, `gmail_list_drafts`, `gmail_list_labels`.

The panel surfaces this status directly, and tells you the exact command to run
when the server is not registered yet.

## Credential backend

`gog` only reads `GOG_KEYRING_BACKEND` / `GOG_KEYRING_PASSWORD` from the process
environment — its own config file is not consulted for these. A headless
Gateway usually starts without a login shell, so those variables are often
missing even though your interactive shell sets them.

The plugin therefore reads `~/.profile`, `~/.bash_profile`, `~/.bashrc` and
`~/.zshrc` and forwards any `GOG_*` variables it finds, so it behaves the same
as the CLI does. If the panel reports that no stored accounts could be read,
set both variables in your shell profile.

## Tests

```bash
npm test
```

Three groups:

- **Pure functions** (`src/core.ts`): gog output parsing, setup-guide
  formatting, shell environment parsing
- **Behaviour** (`test/plugin.test.ts`): drives the whole flow with a fake gog
  CLI (authorize, bind, disconnect, diagnostics)
- **Release guards** (`test/package.test.ts`): package name matches the plugin
  id, no credentials or personal paths leak, the manifest is complete, and
  **no untranslated (CJK) text remains** in the source, the build output, or
  the README

Dependency injection: the plugin's `createHandlers(api, deps)` accepts
replaceable `deps` (exec / fs / env / home), so the tests never call the real
gog and never modify the host environment.

## Security

- Reading the status requires `operator.read`
- Starting authorization, finishing the binding, and disconnecting require `operator.write`
- The authorization link only ever appears in the panel, never in the model conversation
- This plugin **holds no tokens**; it only calls the gog CLI and renders the result

## Install

```bash
openclaw plugins install @rogerchen1997/oauth-connector --accept-capabilities
```

Use the `@owner/name` form — the bare `oauth-connector@latest` spec does not
resolve on the ClawHub registry.

## Publishing a new version

```bash
npm run build
npm pack                                   # ClawPack artifact (npm pack, NOT `openclaw plugins pack`)
clawhub package publish ./oauth-connector-<version>.tgz \
  --family code-plugin \
  --version <version> \
  --tags latest \
  --source-repo rogerchen1997/openclaw-plugin-oauth-connector \
  --source-commit $(git rev-parse HEAD) \
  --changelog "<changelog>"
```

Three things to know:

1. **Use `npm pack`.** `openclaw plugins pack` rewrites `package.json` and
   drops `dist/core.js`, `dist/contract.js`, `dist/control-ui.js` and
   `README.md` from the artifact.
2. **The publish is asynchronous.** The CLI prints `OK. Published` while the
   release is still `pending`; it takes a few minutes to appear. Confirm with
   `clawhub package explore oauth-connector` or `clawhub package moderation-status`.
3. **`--clawscan-note` is rejected** by the registry (`clawScanNote: invalid
   value`). Publish without it.
