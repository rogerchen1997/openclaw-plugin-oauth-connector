import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import "./control-ui.css";

type GogState = "authorized" | "needs-setup" | "not-authorized";

type StatusReport = {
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

const STATE_LABEL: Record<string, string> = {
  authorized: "Connected",
  "needs-setup": "Missing OAuth client",
  "not-authorized": "Not authorized",
};

const STATE_HINT: Record<string, string> = {
  authorized: "A refresh token is stored on this machine. It renews automatically.",
  "needs-setup": "No OAuth client credentials are stored yet. Run: gog auth credentials set <client_secret.json>",
  "not-authorized": "This account has no authorization token yet.",
};

/** Human-friendly labels for the OAuth scopes gog grants for Gmail. */
const SCOPE_LABELS: Record<string, string> = {
  "https://www.googleapis.com/auth/gmail.modify": "Read & modify mail",
  "https://www.googleapis.com/auth/gmail.readonly": "Read mail only",
  "https://www.googleapis.com/auth/gmail.compose": "Compose mail",
  "https://www.googleapis.com/auth/gmail.send": "Send mail",
  "https://www.googleapis.com/auth/gmail.settings.basic": "Manage mail settings",
  "https://www.googleapis.com/auth/gmail.settings.sharing": "Manage forwarding & sharing",
  "https://www.googleapis.com/auth/gmail.metadata": "Read mail metadata",
  "https://www.googleapis.com/auth/userinfo.email": "Read account email",
  openid: "OpenID sign-in",
};

/** Turn a scope URL into a short, readable label. */
function scopeLabel(scope: string): string {
  const known = SCOPE_LABELS[scope];
  if (known) return known;
  const tail = scope.split("/").pop() ?? scope;
  return tail.replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Set a <select>'s value.
 *
 * Assigning `.value` is the normal path, but some DOM implementations expose
 * a getter-only `value` on the select element. Marking the matching option as
 * selected works everywhere, so try that first and fall back to the setter.
 */
function setSelectValue(select: HTMLSelectElement, value: string): void {
  for (const option of Array.from(select.options ?? [])) {
    option.selected = option.value === value;
  }
  try {
    select.value = value;
  } catch {
    // getter-only value: the selected option above is enough
  }
}

export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({
      id: "gmail-connection",
      label: "Gmail Connection",
      page: { id: "gmail-connection" },
      // Fallback only: the manifest's controlUi.navigationIcon (the Gmail SVG)
      // takes precedence wherever the host can render manifest artwork.
      icon: "mail",
    });

    host.ui.registerPage({
      id: "gmail-connection",
      label: "Gmail Connection",
      mount(container, context) {
        const feature = createFeatureClient(contract, context.host);
        const section = document.createElement("section");
        section.className = "oauth-connector-page";

        const heading = document.createElement("h1");
        heading.textContent = "Gmail Connection";
        const intro = document.createElement("p");
        intro.className = "oauth-connector-intro";
        intro.textContent =
          "Connect a Google account for Gmail and expose it to OpenClaw as an MCP server. " +
          "The authorization link is shown only here and never enters the conversation log.";

        const form = document.createElement("div");
        form.className = "oauth-connector-form";

        const accountSelect = document.createElement("select");
        accountSelect.setAttribute("aria-label", "Google account");
        const emailInput = document.createElement("input");
        emailInput.type = "email";
        emailInput.placeholder = "name@example.com";
        emailInput.setAttribute("aria-label", "Google account email");
        const connectButton = document.createElement("button");
        connectButton.type = "button";
        connectButton.textContent = "Connect";

        const swapButton = document.createElement("button");
        swapButton.type = "button";
        swapButton.className = "is-secondary";
        swapButton.textContent = "Use another account";
        swapButton.hidden = true;

        form.append(accountSelect, emailInput, connectButton, swapButton);

        const guideBox = document.createElement("details");
        guideBox.className = "oauth-connector-guide";
        const guideSummary = document.createElement("summary");
        guideSummary.textContent = "Need an OAuth client? Open the setup guide";
        const guideBody = document.createElement("pre");
        guideBody.className = "oauth-connector-raw";
        guideBox.append(guideSummary, guideBody);

        const list = document.createElement("div");
        list.className = "oauth-connector-list";

        const diagnostics = document.createElement("div");
        diagnostics.className = "oauth-connector-diagnostics";

        const status = document.createElement("output");
        status.className = "oauth-connector-status";
        status.setAttribute("aria-live", "polite");

        const flow = document.createElement("div");
        flow.className = "oauth-connector-flow";

        let disposed = false;
        /** Accounts already known to gog, so the user can pick instead of typing. */
        let knownEmails: string[] = [];

        const currentEmail = () => (emailInput.value.trim() || accountSelect.value || "").trim();

        const syncAccountControls = () => {
          const selected = accountSelect.value;
          const options = knownEmails;
          accountSelect.replaceChildren();
          if (options.length === 0) {
            accountSelect.hidden = true;
            emailInput.hidden = false;
          } else {
            accountSelect.hidden = false;
            emailInput.hidden = true;
            for (const email of options) {
              const option = document.createElement("option");
              option.value = email;
              option.textContent = email;
              if (email === selected) option.selected = true;
              accountSelect.append(option);
            }
            if (!selected && options.length > 0) setSelectValue(accountSelect, options[0]!);
          }
          swapButton.hidden = options.length === 0;
          swapButton.textContent = accountSelect.hidden ? "Use another account" : "Pick a known account";
        };

        const render = async () => {
          if (disposed || context.signal.aborted) return;
          try {
            const report = (await feature.invoke("status", {})) as StatusReport;
            if (disposed || context.signal.aborted) return;

            knownEmails = report.connections.map((entry) => entry.email);
            syncAccountControls();

            list.replaceChildren();
            const summary = document.createElement("div");
            summary.className = "oauth-connector-card";
            const summaryHead = document.createElement("header");
            const summaryTitle = document.createElement("h2");
            summaryTitle.textContent = "gog — Google Workspace CLI";
            const authorized = report.connections.some((entry) => entry.state === "authorized");
            const badge = document.createElement("span");
            badge.className = `oauth-connector-badge is-${authorized ? "authorized" : "requires-authorization"}`;
            badge.textContent = !report.gogAvailable
              ? "Not installed"
              : authorized
                ? "Connected"
                : report.clientConfigured
                  ? "Not authorized"
                  : "Missing client";
            summaryHead.append(summaryTitle, badge);

            const summaryHint = document.createElement("p");
            summaryHint.className = "oauth-connector-hint";
            summaryHint.textContent = authorized
              ? `Authorized account${report.connections.filter((e) => e.state === "authorized").length > 1 ? "s" : ""}: ${report.connections
                  .filter((entry) => entry.state === "authorized")
                  .map((entry) => entry.email)
                  .join(", ")}`
              : report.clientConfigured
                ? "Client credentials are stored, but no account has been authorized yet."
                : "Create an OAuth client in Google Cloud Console first, then run: gog auth credentials set <client_secret.json>";

            const mcpRow = document.createElement("p");
            mcpRow.className = "oauth-connector-hint";
            mcpRow.textContent = report.mcpRegistered
              ? "Registered as an OpenClaw MCP server — the Gmail tools are ready to use."
              : "Not registered as an MCP server yet. After authorizing, add it with: openclaw mcp set gog-gmail";

            summary.append(summaryHead, summaryHint, mcpRow);
            list.append(summary);

            diagnostics.replaceChildren();
            for (const hint of report.diagnostics) {
              const row = document.createElement("p");
              row.className = "oauth-connector-diagnostic";
              row.textContent = hint;
              diagnostics.append(row);
            }

            if (report.connections.length === 0) {
              const empty = document.createElement("p");
              empty.className = "oauth-connector-empty";
              empty.textContent =
                "No Google account is connected yet. Enter an email address above and click Connect to start the sign-in.";
              list.append(empty);
            }

            for (const connection of report.connections) {
              list.append(renderAccount(connection));
            }
          } catch (error) {
            if (disposed || context.signal.aborted) return;
            status.textContent = `Could not read status: ${String(error)}`;
          }
        };

        const renderAccount = (connection: StatusReport["connections"][number]) => {
          const email = connection.email;
          const state = connection.state as GogState;
          const card = document.createElement("article");
          card.className = "oauth-connector-card";
          const head = document.createElement("header");
          const title = document.createElement("h2");
          title.textContent = email;
          const badge = document.createElement("span");
          badge.className = `oauth-connector-badge is-${state === "authorized" ? "authorized" : "requires-authorization"}`;
          badge.textContent = STATE_LABEL[state] ?? state;
          head.append(title, badge);
          const hint = document.createElement("p");
          hint.className = "oauth-connector-hint";
          hint.textContent = STATE_HINT[state] ?? "";

          card.append(head, hint);

          // Gmail scope summary: what the connected token can actually do.
          if (state === "authorized" && connection.services.length > 0) {
            const services = document.createElement("p");
            services.className = "oauth-connector-hint";
            services.textContent = `Services: ${connection.services.join(", ")}`;
            card.append(services);
          }

          if (state === "authorized" && connection.scopes.length > 0) {
            const scopesBox = document.createElement("details");
            scopesBox.className = "oauth-connector-scopes";
            const scopesSummary = document.createElement("summary");
            scopesSummary.textContent = `Permissions granted (${connection.scopes.length})`;
            const scopesList = document.createElement("ul");
            for (const scope of connection.scopes) {
              const item = document.createElement("li");
              item.textContent = scopeLabel(scope);
              scopesList.append(item);
            }
            scopesBox.append(scopesSummary, scopesList);
            card.append(scopesBox);
          }

          const actions = document.createElement("div");
          actions.className = "oauth-connector-actions";
          const disconnect = document.createElement("button");
          disconnect.type = "button";
          disconnect.className = "is-secondary";
          disconnect.textContent = "Disconnect";
          disconnect.disabled = state !== "authorized";
          disconnect.onclick = async () => {
            disconnect.disabled = true;
            status.textContent = "";
            try {
              const result = await feature.invoke("disconnect", { email });
              status.textContent = result.disconnected
                ? `${email} was disconnected.`
                : `Could not disconnect ${email}.`;
              await render();
            } catch (error) {
              status.textContent = `Could not disconnect: ${String(error)}`;
              disconnect.disabled = false;
            }
          };
          actions.append(disconnect);
          card.append(actions);
          return card;
        };

        const openFlow = async () => {
          const email = currentEmail();
          if (!email) {
            status.textContent = "Enter a Google account email address first.";
            return;
          }
          connectButton.disabled = true;
          status.textContent = "Opening the Google sign-in…";
          flow.replaceChildren();
          try {
            const link = await feature.invoke("start", { email });
            if (disposed || context.signal.aborted) return;
            status.textContent = "";
            if (link.status === "authorized") {
              status.textContent = `${email} is already authorized.`;
              await render();
              connectButton.disabled = false;
              return;
            }
            if (link.status === "expired") {
              status.textContent = "The authorization link expired. Click Connect again to get a new one.";
              connectButton.disabled = false;
              return;
            }

            const steps = document.createElement("ol");
            steps.className = "oauth-connector-steps";
            const stepOne = document.createElement("li");
            stepOne.textContent = "Open the link below in a browser on any phone or computer.";
            const stepTwo = document.createElement("li");
            stepTwo.textContent = "Sign in with your Google account and approve the access.";
            const stepThree = document.createElement("li");
            stepThree.textContent =
              "The browser lands on a page that cannot load — that is expected.";
            const stepFour = document.createElement("li");
            stepFour.textContent = "Copy the full URL from the address bar and paste it below.";
            steps.append(stepOne, stepTwo, stepThree, stepFour);

            const linkBox = document.createElement("div");
            linkBox.className = "oauth-connector-link";
            const anchor = document.createElement("a");
            anchor.href = link.authorizationUrl;
            anchor.target = "_blank";
            anchor.rel = "noopener noreferrer";
            anchor.textContent = "Open the authorization link";
            const copyButton = document.createElement("button");
            copyButton.type = "button";
            copyButton.className = "is-secondary";
            copyButton.textContent = "Copy link";
            copyButton.onclick = async () => {
              try {
                await navigator.clipboard.writeText(link.authorizationUrl);
                status.textContent = "Authorization link copied.";
              } catch {
                status.textContent = "Copy failed — please select the link and copy it manually.";
              }
            };
            const raw = document.createElement("code");
            raw.className = "oauth-connector-raw";
            raw.textContent = link.authorizationUrl;
            linkBox.append(anchor, copyButton, raw);

            const input = document.createElement("input");
            input.type = "text";
            input.placeholder = "Paste the full callback URL from your address bar";
            input.setAttribute("aria-label", "Callback URL");

            const submit = document.createElement("button");
            submit.type = "button";
            submit.textContent = "Finish connecting";
            submit.onclick = async () => {
              submit.disabled = true;
              status.textContent = "Exchanging the callback URL…";
              try {
                const done = await feature.invoke("complete", { email, authUrl: input.value.trim() });
                status.textContent = done.authorized
                  ? `${email} is connected.`
                  : `Authorization did not complete: ${done.message}`;
                await render();
              } catch (error) {
                status.textContent = `Could not finish connecting: ${String(error)}`;
              } finally {
                submit.disabled = false;
              }
            };

            const cancel = document.createElement("button");
            cancel.type = "button";
            cancel.className = "is-secondary";
            cancel.textContent = "Cancel";
            cancel.onclick = () => {
              flow.replaceChildren();
              connectButton.disabled = false;
              status.textContent = "";
            };

            flow.append(steps, linkBox, input, submit, cancel);
          } catch (error) {
            status.textContent = `Could not create the authorization link: ${String(error)}`;
          } finally {
            connectButton.disabled = false;
          }
        };

        connectButton.onclick = () => void openFlow();

        swapButton.onclick = () => {
          const usingSelect = !accountSelect.hidden;
          accountSelect.hidden = usingSelect;
          emailInput.hidden = !usingSelect;
          emailInput.value = accountSelect.value;
          swapButton.textContent = usingSelect ? "Pick a known account" : "Use another account";
          emailInput.focus();
        };

        guideBox.addEventListener("toggle", async () => {
          if (!guideBox.open || guideBody.textContent) return;
          const email = currentEmail();
          if (!email) {
            guideBody.textContent = "Enter a Google account email address above first.";
            return;
          }
          guideBody.textContent = "Loading setup steps…";
          try {
            const guide = await feature.invoke("setup-guide", { email });
            guideBody.textContent = guide.guide;
          } catch (error) {
            guideBody.textContent = `Could not load the guide: ${String(error)}`;
          }
        });

        section.append(heading, intro, form, guideBox, list, diagnostics, flow, status);
        container.append(section);
        void render();

        return {
          dispose: () => {
            disposed = true;
            section.remove();
          },
        };
      },
    });
  },
});
