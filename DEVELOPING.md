# Developing this plugin

Maintainer notes. These describe the local checkout and the release process,
not how users install or run the plugin.

## Local checkout and the Gateway runtime copy

The source of truth is this repository. When the plugin is developed outside
the Gateway's extension directory, the Gateway serves the installed copy, so a
build has to be synced across before it takes effect:

```bash
npm run build
./scripts/sync-runtime.sh
openclaw plugins reload oauth-connector
```

`sync-runtime.sh` copies `dist/`, `src/`, `assets/` and the manifest/package
files into the runtime extension directory, rebuilds the Control UI bundle
there, and prunes stale content-hashed bundles. Use
`./scripts/sync-runtime.sh --no-build` to sync an existing `dist/`.

> `openclaw plugins reload` works while the Gateway is running, but
> `openclaw mcp probe/doctor` needs **exclusive** state ownership and is
> rejected while the Gateway is up (E-087/E-088).

## Publishing a new version

```bash
npm run build
npm pack                                   # ClawPack artifact (npm pack, NOT `openclaw plugins pack`)
clawhub package publish ./oauth-connector-<version>.tgz \
  --family code-plugin \
  --version <version> \
  --tags latest \
  --source-repo <owner>/<repo> \
  --source-commit $(git rev-parse HEAD) \
  --changelog "<changelog>"
```

Things to know:

1. **Use `npm pack`.** `openclaw plugins pack` rewrites `package.json` and
   drops `dist/core.js`, `dist/contract.js`, `dist/control-ui.js` and
   `README.md` from the artifact.
2. **The publish is asynchronous.** The CLI prints `OK. Published` while the
   release is still `pending`; it can take 10+ minutes to appear. Confirm with
   `clawhub package explore oauth-connector` or
   `clawhub package moderation-status`. Do not churn out new version numbers
   while one is still pending.
3. **`--clawscan-note` is rejected** by the registry (`clawScanNote: invalid
   value`). Publish without it.
4. **The registry icon comes from `assets/icon.png`** (the portable PNG icon),
   not from the manifest SVG. It must be an RGBA PNG (the listing draws it on a
   dark background). Keep `assets/icon.svg` in sync for the in-app Control UI.
5. **Exactly one category.** The manifest `categories` field takes a single
   slug from the registry taxonomy (e.g. `integrations`). Declaring more than
   one is rejected: "New plugin releases must declare exactly one category
   from the current taxonomy."

## Why not Composio

`gog` talks to the Google APIs directly: one Google sign-in, refresh tokens in
local keyring storage, and `gog mcp` as a stdio MCP server with
`--gmail-no-send` blocking outbound mail.
