import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

/**
 * DOM-level tests for the Control UI page.
 *
 * The page is mounted against a real DOM (linkedom) with a stubbed plugin
 * host, so the assertions cover what the operator actually sees: English
 * labels, badges, empty states, and the granted-permissions summary.
 */

type FakeStatus = {
  clientConfigured: boolean;
  connections: Array<{
    email: string;
    state: string;
    tokenStored: boolean;
    services: string[];
    scopes: string[];
  }>;
  services: string[];
  mcpRegistered: boolean;
  gogAvailable: boolean;
  gmailAvailable: boolean;
  diagnostics: string[];
};

const baseStatus: FakeStatus = {
  clientConfigured: true,
  connections: [],
  services: ["gmail"],
  mcpRegistered: true,
  gogAvailable: true,
  gmailAvailable: false,
  diagnostics: [],
};

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * Mount the Control UI page against a stubbed plugin host.
 *
 * `createFeatureClient` resolves operations through `host.request`, so the
 * stub answers `plugins.sessionAction` with the supplied status.
 */
async function mountPage(status: FakeStatus): Promise<{
  container: HTMLElement;
  text: () => string;
  dispose: () => void;
}> {
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;

  const { document, window } = parseHTML(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  globalThis.document = document as unknown as Document;
  globalThis.window = window as unknown as Window & typeof globalThis;

  const mod = await import("../dist/control-ui.js");
  const plugin = mod.default as { activate: (host: unknown) => void };

  let pageMount:
    | ((container: HTMLElement, context: unknown) => { dispose?: () => void })
    | undefined;

  const host = {
    ui: {
      registerNavigation: () => {},
      registerPage: (page: {
        mount: (container: HTMLElement, context: unknown) => { dispose?: () => void };
      }) => {
        pageMount = page.mount;
      },
    },
  };

  plugin.activate(host);
  assert.ok(pageMount, "the plugin must register a page");

  const abortController = new AbortController();
  const pluginHost = {
    pluginId: "oauth-connector",
    signal: abortController.signal,
    request: async (method: string, payload: { actionId?: string }) => {
      if (method === "plugins.sessionAction") {
        if (payload.actionId === "status") return { ok: true, result: status };
        throw new Error(`unexpected action: ${payload.actionId}`);
      }
      throw new Error(`unexpected method: ${method}`);
    },
    onEvent: () => () => {},
    subscribe: () => () => {},
    connection: { connected: true },
  };

  const container = document.getElementById("root") as unknown as HTMLElement;
  const disposer = pageMount(container, {
    host: pluginHost,
    signal: abortController.signal,
  });

  // Let the initial render() settle.
  await new Promise((resolve) => setTimeout(resolve, 10));

  return {
    container,
    text: () => container.textContent ?? "",
    dispose: () => {
      disposer.dispose?.();
      abortController.abort();
      globalThis.document = savedDocument;
      globalThis.window = savedWindow;
    },
  };
}

describe("Control UI page", () => {
  test("renders English headings, checklist and labels", async () => {
    const page = await mountPage(baseStatus);
    const text = page.text();
    page.dispose();

    assert.match(text, /Gmail Connection/);
    assert.match(text, /Connect/);
    // The wizard checklist shows every step, not a single blob of status.
    assert.match(text, /Google Workspace CLI available/);
    assert.match(text, /OAuth client stored/);
    assert.match(text, /Google account authorized/);
    assert.match(text, /Registered as an MCP server/);
    assert.ok(!CJK.test(text), "the page must not contain CJK text");
  });

  test("shows the connected badge and permissions for an authorized account", async () => {
    const page = await mountPage({
      ...baseStatus,
      gmailAvailable: true,
      connections: [
        {
          email: "user@example.com",
          state: "authorized",
          tokenStored: true,
          services: ["gmail"],
          scopes: ["https://www.googleapis.com/auth/gmail.modify"],
        },
      ],
    });
    const text = page.text();
    page.dispose();

    assert.match(text, /Connected/);
    assert.match(text, /user@example\.com/);
    assert.match(text, /Services: gmail/);
    assert.match(text, /Permissions granted/);
    assert.match(text, /Read & modify mail/);
  });

  test("shows an empty state when no account is connected", async () => {
    const page = await mountPage(baseStatus);
    const text = page.text();
    page.dispose();
    assert.match(text, /No Google account is connected yet/);
  });

  test("surfaces diagnostics as readable hints", async () => {
    const page = await mountPage({
      ...baseStatus,
      gogAvailable: false,
      diagnostics: ["The gog command was not found. Install the gog CLI or put it on PATH."],
    });
    const text = page.text();
    page.dispose();
    assert.match(text, /gog command was not found/);
  });

  test("shows the paste box and guide when no client is stored", async () => {
    const page = await mountPage({
      ...baseStatus,
      clientConfigured: false,
      mcpRegistered: false,
    });
    const text = page.text();
    page.dispose();

    assert.match(text, /Create a Desktop app OAuth client/);
    assert.match(text, /Store an OAuth client/);
    assert.match(text, /How do I get a client_secret\.json/);
  });

  test("hides the credential paste box once a client is stored", async () => {
    const page = await mountPage({ ...baseStatus, clientConfigured: true });

    // The <details> element is marked hidden when a client is already stored.
    const details = page.container.querySelectorAll("details");
    const credential = Array.from(details).find((d) =>
      (d.querySelector("summary")?.textContent ?? "").includes("Store an OAuth client"),
    );
    assert.ok(credential, "the credential panel should exist");
    assert.ok(credential.hidden, "the credential panel should be hidden when configured");

    page.dispose();
  });
});
