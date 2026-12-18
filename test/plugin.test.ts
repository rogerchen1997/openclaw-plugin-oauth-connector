import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  resolveGogBin,
  discoverGogEnv,
  gogEnv,
  runGog,
  createHandlers,
  type PluginDeps,
} from "../dist/index.js";

/** Build a fake dependency set: a scripted gog CLI, a fake home, a fake env. */
function makeDeps(options: {
  gogOutputs?: Record<string, { stdout?: string; stderr?: string; fail?: boolean }>;
  homeFiles?: Record<string, string>;
  env?: Record<string, string>;
  whichPath?: string;
  existingPaths?: string[];
}): PluginDeps & { calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> } {
  const calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const outputs = options.gogOutputs ?? {};

  const deps: PluginDeps & { calls: typeof calls } = {
    calls,
    exec: async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      if (file === "which") {
        if (options.whichPath) return { stdout: options.whichPath, stderr: "" };
        throw new Error("which: not found");
      }
      const key = args.join(" ");
      const match = Object.entries(outputs).find(([k]) => key.includes(k));
      if (!match) return { stdout: "", stderr: "" };
      const out = match[1];
      if (out.fail) throw Object.assign(new Error(out.stderr ?? "failed"), { stdout: out.stdout ?? "" });
      return { stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
    },
    exists: (path) => {
      if (options.existingPaths?.includes(path)) return true;
      return Object.keys(options.homeFiles ?? {}).some((rel) => path.endsWith(rel));
    },
    readFile: (path) => {
      const key = Object.keys(options.homeFiles ?? {}).find((rel) => path.endsWith(rel));
      if (!key) throw new Error(`no such file: ${path}`);
      return options.homeFiles![key]!;
    },
    home: () => "/home/tester",
    env: () => options.env ?? {},
  };
  return deps;
}

describe("resolveGogBin", () => {
  test("prefers the PATH lookup result", async () => {
    const deps = makeDeps({ whichPath: "/usr/local/bin/gog" });
    assert.equal(await resolveGogBin(deps), "/usr/local/bin/gog");
  });

  test("falls back to the per-user install path when PATH misses", async () => {
    const deps = makeDeps({
      whichPath: undefined,
      existingPaths: ["/home/tester/.local/bin/gog"],
    });
    assert.equal(await resolveGogBin(deps), "/home/tester/.local/bin/gog");
  });

  test("returns the bare command name when nothing is found", async () => {
    const deps = makeDeps({});
    assert.equal(await resolveGogBin(deps), "gog");
  });

  test("never embeds a machine-specific home path in the result", async () => {
    const deps = makeDeps({ whichPath: "/opt/tools/gog" });
    const resolved = await resolveGogBin(deps);
    assert.ok(!resolved.includes("/home/tester"));
  });
});

describe("discoverGogEnv", () => {
  test("reads GOG_ variables from the shell profile", () => {
    const deps = makeDeps({
      homeFiles: {
        ".profile": "export GOG_KEYRING_BACKEND=file\nexport GOG_KEYRING_PASSWORD=secret\n",
      },
    });
    const found = discoverGogEnv(deps);
    assert.equal(found.GOG_KEYRING_BACKEND, "file");
    assert.equal(found.GOG_KEYRING_PASSWORD, "secret");
  });

  test("reads from .bashrc when .profile has none", () => {
    const deps = makeDeps({ homeFiles: { ".bashrc": "export GOG_KEYRING_BACKEND=file\n" } });
    assert.equal(discoverGogEnv(deps).GOG_KEYRING_BACKEND, "file");
  });

  test("ignores non-GOG variables in shell files", () => {
    const deps = makeDeps({ homeFiles: { ".profile": "export PATH=/x\n" } });
    assert.deepEqual(Object.keys(discoverGogEnv(deps)), []);
  });

  test("skips unreadable shell files without throwing", () => {
    const deps = makeDeps({ homeFiles: { ".profile": "" } });
    assert.doesNotThrow(() => discoverGogEnv(deps));
  });
});

describe("gogEnv", () => {
  test("prefers the live process environment over the shell file", () => {
    const deps = makeDeps({
      env: { GOG_KEYRING_BACKEND: "from-env" },
      homeFiles: { ".profile": "export GOG_KEYRING_BACKEND=from-file\n" },
    });
    assert.equal(gogEnv(deps).GOG_KEYRING_BACKEND, "from-env");
  });

  test("falls back to the shell file when the process env lacks it", () => {
    const deps = makeDeps({
      env: {},
      homeFiles: { ".profile": "export GOG_KEYRING_BACKEND=from-file\n" },
    });
    assert.equal(gogEnv(deps).GOG_KEYRING_BACKEND, "from-file");
  });

  test("only forwards GOG_ variables", () => {
    const deps = makeDeps({
      env: { GOG_KEYRING_BACKEND: "file", SECRET_TOKEN: "leak", HOME: "/root" },
    });
    const out = gogEnv(deps);
    assert.ok("GOG_KEYRING_BACKEND" in out);
    assert.ok(!("SECRET_TOKEN" in out));
    assert.ok(!("HOME" in out));
  });
});

describe("runGog", () => {
  test("passes the resolved credential environment to the child process", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      env: {},
      homeFiles: { ".profile": "export GOG_KEYRING_BACKEND=file\n" },
      gogOutputs: { "auth list": { stdout: "{}" } },
    });
    await runGog(["auth", "list", "--json"], deps);
    const call = deps.calls.find((c) => c.args.includes("list"));
    assert.equal(call?.env?.GOG_KEYRING_BACKEND, "file");
  });

  test("reports a failed command instead of throwing", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth list": { stderr: "boom", fail: true } },
    });
    const result = await runGog(["auth", "list"], deps);
    assert.equal(result.failed, true);
    assert.match(result.stderr, /boom/);
  });
});

describe("createHandlers", () => {
  const api = { config: { mcp: { servers: { "gog-gmail": {} } } } };

  test("status reports an authorized account", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "CLIENT   PATH\ndefault  /x.json  true\n" },
        "auth list --json": {
          stdout: JSON.stringify({ accounts: [{ email: "a@b.com", auth: "oauth", services: ["gmail"] }] }),
        },
        "auth services": { stdout: "gmail   true   Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.connections.length, 1);
    assert.equal(status.connections[0]!.state, "authorized");
    assert.equal(status.connections[0]!.tokenStored, true);
  });

  test("status marks an account without a token as not-authorized", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "CLIENT   PATH\ndefault  /x.json  true\n" },
        "auth list --json": { stdout: JSON.stringify({ accounts: [{ email: "a@b.com", auth: "none" }] }) },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.connections[0]!.state, "not-authorized");
  });

  test("status flags a missing OAuth client", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "No OAuth client credentials stored\n" },
        "auth list --json": { stdout: JSON.stringify({ accounts: [] }) },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.clientConfigured, false);
    assert.ok(status.diagnostics.some((d) => d.includes("credentials set")));
  });

  test("status exposes the per-account services and scopes", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "ok\n" },
        "auth list --json": {
          stdout: JSON.stringify({
            accounts: [
              {
                email: "a@b.com",
                auth: "oauth",
                services: ["gmail"],
                scopes: ["https://www.googleapis.com/auth/gmail.modify"],
              },
            ],
          }),
        },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.deepEqual(status.connections[0]!.services, ["gmail"]);
    assert.deepEqual(status.connections[0]!.scopes, ["https://www.googleapis.com/auth/gmail.modify"]);
    assert.equal(status.gmailAvailable, true);
  });

  test("status warns when Gmail is not enabled for the authorized account", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "ok\n" },
        "auth list --json": {
          stdout: JSON.stringify({ accounts: [{ email: "a@b.com", auth: "oauth", services: ["calendar"] }] }),
        },
        "auth services": { stdout: "calendar  true  Calendar API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.gmailAvailable, false);
    assert.ok(status.diagnostics.some((d) => /Gmail service is not enabled/i.test(d)));
  });

  test("status suggests the mcp command when the server is not registered", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "ok\n" },
        "auth list --json": {
          stdout: JSON.stringify({ accounts: [{ email: "a@b.com", auth: "oauth", services: ["gmail"] }] }),
        },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers({ config: { mcp: { servers: {} } } }, deps);
    const status = await handlers.status();
    assert.equal(status.mcpRegistered, false);
    assert.ok(status.diagnostics.some((d) => /openclaw mcp set gog-gmail/.test(d)));
  });

  test("status reports gog as unavailable when the CLI cannot run", async () => {
    const deps = makeDeps({
      whichPath: undefined,
      existingPaths: [],
      gogOutputs: { "auth list": { stderr: "ENOENT: no such file", fail: true } },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.gogAvailable, false);
    assert.ok(status.diagnostics.some((d) => /gog command was not found/i.test(d)));
  });

  test("status explains an unreadable credential store", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "CLIENT   PATH\ndefault  /x.json  true\n" },
        "auth list --json": { stdout: JSON.stringify({ accounts: [] }) },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.ok(status.diagnostics.some((d) => d.includes("GOG_KEYRING")));
  });

  test("status detects an MCP server registration", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth credentials list": { stdout: "ok\n" },
        "auth list --json": { stdout: JSON.stringify({ accounts: [] }) },
        "auth services": { stdout: "gmail  true  Gmail API\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const status = await handlers.status();
    assert.equal(status.mcpRegistered, true);
  });

  test("start returns the authorization URL and a redirect status", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth add": { stdout: "auth_url\thttps://accounts.google.com/o/oauth2/auth?x=1\nstate_reused\tfalse\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const link = await handlers.start({ email: "a@b.com" });
    assert.equal(link.status, "redirect");
    assert.match(link.authorizationUrl, /accounts\.google\.com/);
  });

  test("start fails loudly when gog returns no URL", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth add": { stdout: "no url here\n" } },
    });
    const handlers = createHandlers(api, deps);
    await assert.rejects(() => handlers.start({ email: "a@b.com" }), /Could not start the Google sign-in/);
  });

  test("complete reports success when the exchange succeeds", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth add": { stdout: "email\ta@b.com\nservices\tgmail\nclient\tdefault\n" } },
    });
    const handlers = createHandlers(api, deps);
    const done = await handlers.complete({ email: "a@b.com", authUrl: "http://localhost/?code=x&state=y" });
    assert.equal(done.authorized, true);
  });

  test("complete reports failure when gog says the auth state is missing", async () => {
    // Real gog wording: contains none of error/invalid/failed/expired.
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth add": { stdout: "manual auth state missing; start a new manual flow or run remote step 1 again\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const done = await handlers.complete({ email: "a@b.com", authUrl: "http://localhost/?code=x&state=y" });
    assert.equal(done.authorized, false);
  });

  test("complete reports failure when the redirect URL has no state", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth add": { stdout: "missing state in redirect URL\n" } },
    });
    const handlers = createHandlers(api, deps);
    const done = await handlers.complete({ email: "a@b.com", authUrl: "http://localhost/?code=x" });
    assert.equal(done.authorized, false);
  });

  test("complete reports failure when the redirect URL has no code", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth add": { stdout: "no code found in URL\n" } },
    });
    const handlers = createHandlers(api, deps);
    const done = await handlers.complete({ email: "a@b.com", authUrl: "http://localhost/?state=y" });
    assert.equal(done.authorized, false);
  });

  test("complete rejects an account mismatch with an explicit hint", async () => {
    // gog: "authorized as other@x.com, expected a@b.com"
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth add": { stdout: "authorized as other@example.com, expected a@b.com\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const done = await handlers.complete({ email: "a@b.com", authUrl: "http://localhost/?code=x&state=y" });
    assert.equal(done.authorized, false);
    assert.match(done.message, /does not match the requested account/);
  });

  test("complete rejects an empty callback URL before touching gog", async () => {
    const deps = makeDeps({ whichPath: "/usr/local/bin/gog" });
    const handlers = createHandlers(api, deps);
    await assert.rejects(
      () => handlers.complete({ email: "a@b.com", authUrl: "   " }),
      /Paste the complete Google callback URL/,
    );
    assert.equal(deps.calls.filter((c) => c.args.includes("add")).length, 0);
  });

  test("disconnect reports success and clears the account", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth remove": { stdout: "removed\ta@b.com\n" } },
    });
    const handlers = createHandlers(api, deps);
    const result = await handlers.disconnect({ email: "a@b.com" });
    assert.equal(result.disconnected, true);
  });

  test("disconnect reports failure when gog errors", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: { "auth remove": { stderr: "Error: not found", fail: true } },
    });
    const handlers = createHandlers(api, deps);
    const result = await handlers.disconnect({ email: "a@b.com" });
    assert.equal(result.disconnected, false);
  });

  test("setup-guide returns a checklist for the account", async () => {
    const deps = makeDeps({
      whichPath: "/usr/local/bin/gog",
      gogOutputs: {
        "auth setup": { stdout: "next_1\tCreate a Google Cloud project\nnext_2\tDownload client_secret.json\n" },
      },
    });
    const handlers = createHandlers(api, deps);
    const guide = await handlers["setup-guide"]({ email: "a@b.com" });
    assert.match(guide.guide, /Create a Google Cloud project/);
    assert.match(guide.guide, /a@b\.com/);
  });
});
