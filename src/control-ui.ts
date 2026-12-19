import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import "./control-ui.css";

type GogState = "authorized" | "needs-setup" | "not-authorized";

type Connection = {
  email: string;
  state: string;
  tokenStored: boolean;
  services: string[];
  scopes: string[];
};

type StatusReport = {
  clientConfigured: boolean;
  connections: Connection[];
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
  "needs-setup": "No OAuth client credentials are stored yet.",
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

/** The five checks that make the connection usable, in the order to fix them. */
type StepKey = "cli" | "client" | "account" | "gmail" | "mcp";

type StepState = {
  key: StepKey;
  title: string;
  done: boolean;
  /** What is true once the step is done. */
  doneText: string;
  /** What to do when it is not. */
  todoText: string;
};

function buildSteps(report: StatusReport): StepState[] {
  const authorized = report.connections.filter((c) => c.state === "authorized");
  const accounts = authorized.map((c) => c.email).join(", ");

  return [
    {
      key: "cli",
      title: "Google Workspace CLI available",
      done: report.gogAvailable,
      doneText: "gog is installed and runnable.",
      todoText:
        "The gog command was not found. Install the Google Workspace CLI and make sure it is on PATH, then reload this page.",
    },
    {
      key: "client",
      title: "OAuth client stored",
      done: report.clientConfigured,
      doneText: "An OAuth client is stored on this machine.",
      todoText:
        "Create a Desktop app OAuth client in Google Cloud Console, then paste its client_secret.json below. Nothing has to be copied onto this machine.",
    },
    {
      key: "account",
      title: "Google account authorized",
      done: authorized.length > 0,
      doneText: accounts ? `Authorized: ${accounts}` : "Authorized.",
      todoText: report.clientConfigured
        ? "Enter your email address below and click Connect, then paste the callback URL back."
        : "Store an OAuth client first — authorizing needs it.",
    },
    {
      key: "gmail",
      title: "Gmail access granted",
      done: report.gmailAvailable,
      doneText: "The stored token covers Gmail.",
      todoText: "Re-authorize the account so the Gmail service is included.",
    },
    {
      key: "mcp",
      title: "Registered as an MCP server",
      done: report.mcpRegistered,
      doneText: "Registered — the Gmail tools are ready to use.",
      todoText: "Click the button below to register the Gmail tools with OpenClaw.",
    },
  ];
}

/** Index of the first unfinished step, or -1 when everything is done. */
function firstOpenStep(steps: StepState[]): number {
  return steps.findIndex((step) => !step.done);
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
          "Connect a Google account so its Gmail can be used through OpenClaw. " +
          "Work down the checklist — each step shows what is done and what is left. " +
          "The authorization link is shown only here and never enters the conversation log.";

        const checklist = document.createElement("ol");
        checklist.className = "oauth-connector-checklist";

        const list = document.createElement("div");
        list.className = "oauth-connector-list";

        const status = document.createElement("output");
        status.className = "oauth-connector-status";
        status.setAttribute("aria-live", "polite");

        const flow = document.createElement("div");
        flow.className = "oauth-connector-flow";

        // --- credential step -------------------------------------------------
        const credentialBox = document.createElement("details");
        credentialBox.className = "oauth-connector-panel";
        const credentialSummary = document.createElement("summary");
        credentialSummary.textContent = "Store an OAuth client (paste client_secret.json)";
        const credentialBody = document.createElement("div");
        credentialBody.className = "oauth-connector-panel-body";
        const credentialHint = document.createElement("p");
        credentialHint.className = "oauth-connector-hint";
        credentialHint.textContent =
          "Create a Desktop app OAuth client in Google Cloud Console, download client_secret.json, open it in a text editor and paste the whole contents here.";
        const credentialInput = document.createElement("textarea");
        credentialInput.rows = 6;
        credentialInput.placeholder = '{\n  "installed": {\n    "client_id": "...apps.googleusercontent.com",\n    "client_secret": "...",\n    "redirect_uris": ["http://localhost"]\n  }\n}';
        credentialInput.setAttribute("aria-label", "client_secret.json contents");
        const credentialButton = document.createElement("button");
        credentialButton.type = "button";
        credentialButton.textContent = "Store OAuth client";
        const credentialStatus = document.createElement("output");
        credentialStatus.className = "oauth-connector-status";
        credentialStatus.setAttribute("aria-live", "polite");
        credentialBody.append(credentialHint, credentialInput, credentialButton, credentialStatus);
        credentialBox.append(credentialSummary, credentialBody);

        // --- guide -----------------------------------------------------------
        const guideBox = document.createElement("details");
        guideBox.className = "oauth-connector-panel";
        const guideSummary = document.createElement("summary");
        guideSummary.textContent = "How do I get a client_secret.json?";
        const guideBody = document.createElement("pre");
        guideBody.className = "oauth-connector-raw";
        guideBox.append(guideSummary, guideBody);

        // --- account step ----------------------------------------------------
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

        // --- mcp step --------------------------------------------------------
        const mcpBox = document.createElement("div");
        mcpBox.className = "oauth-connector-panel";
        const mcpHint = document.createElement("p");
        mcpHint.className = "oauth-connector-hint";
        mcpHint.textContent =
          "Register the Gmail tools (search, read, labels, drafts) as an OpenClaw MCP server. Sending mail stays blocked.";
        const mcpButton = document.createElement("button");
        mcpButton.type = "button";
        mcpButton.textContent = "Register Gmail tools";
        mcpBox.append(mcpHint, mcpButton);

        const diagnostics = document.createElement("div");
        diagnostics.className = "oauth-connector-diagnostics";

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

        const renderChecklist = (report: StatusReport) => {
          const steps = buildSteps(report);
          const open = firstOpenStep(steps);
          checklist.replaceChildren();
          steps.forEach((step, index) => {
            const item = document.createElement("li");
            item.className = `oauth-connector-step is-${step.done ? "done" : index === open ? "next" : "todo"}`;
            const head = document.createElement("div");
            head.className = "oauth-connector-step-head";
            const mark = document.createElement("span");
            mark.className = "oauth-connector-step-mark";
            mark.textContent = step.done ? "✓" : String(index + 1);
            mark.setAttribute("aria-hidden", "true");
            const title = document.createElement("span");
            title.className = "oauth-connector-step-title";
            title.textContent = step.title;
            head.append(mark, title);
            const detail = document.createElement("p");
            detail.className = "oauth-connector-step-detail";
            detail.textContent = step.done ? step.doneText : step.todoText;
            item.append(head, detail);
            checklist.append(item);
          });

          // Only offer the controls that are actually needed right now.
          const needsClient = !report.clientConfigured;
          credentialBox.hidden = !needsClient && !credentialBox.open;
          if (needsClient) credentialBox.open = true;
          guideBox.hidden = !needsClient;
          mcpBox.hidden = report.mcpRegistered || authorizedCount(report) === 0;
          connectButton.disabled = !report.gogAvailable || !report.clientConfigured;
          connectButton.title = connectButton.disabled
            ? !report.gogAvailable
              ? "Install the gog CLI first."
              : "Store an OAuth client first."
            : "";
        };

        const authorizedCount = (report: StatusReport) =>
          report.connections.filter((c) => c.state === "authorized").length;

        const render = async () => {
          if (disposed || context.signal.aborted) return;
          try {
            const report = (await feature.invoke("status", {})) as StatusReport;
            if (disposed || context.signal.aborted) return;

            knownEmails = report.connections.map((entry) => entry.email);
            syncAccountControls();
            renderChecklist(report);

            list.replaceChildren();
            for (const connection of report.connections) {
              list.append(renderAccount(connection));
            }
            if (report.connections.length === 0) {
              const empty = document.createElement("p");
              empty.className = "oauth-connector-empty";
              empty.textContent = "No Google account is connected yet.";
              list.append(empty);
            }

            diagnostics.replaceChildren();
            for (const hint of report.diagnostics) {
              const row = document.createElement("p");
              row.className = "oauth-connector-diagnostic";
              row.textContent = hint;
              diagnostics.append(row);
            }
          } catch (error) {
            if (disposed || context.signal.aborted) return;
            status.textContent = `Could not read status: ${String(error)}`;
          }
        };

        const renderAccount = (connection: Connection) => {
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
            for (const text of [
              "Open the link below in a browser on any phone or computer.",
              "Sign in with your Google account and approve the access.",
              "The browser lands on a page that cannot load — that is expected.",
              "Copy the full URL from the address bar and paste it below.",
            ]) {
              const item = document.createElement("li");
              item.textContent = text;
              steps.append(item);
            }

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
                status.textContent = done.authorized ? `${email} is connected.` : done.message;
                if (done.authorized) flow.replaceChildren();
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
            status.textContent = String(error);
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

        credentialButton.onclick = async () => {
          const json = credentialInput.value.trim();
          if (!json) {
            credentialStatus.textContent = "Paste the contents of client_secret.json first.";
            return;
          }
          credentialButton.disabled = true;
          credentialStatus.textContent = "Storing the OAuth client…";
          try {
            const result = await feature.invoke("set-credentials", { clientSecretJson: json });
            credentialStatus.textContent = result.message;
            if (result.stored) {
              credentialInput.value = "";
              credentialBox.open = false;
              await render();
            }
          } catch (error) {
            credentialStatus.textContent = `Could not store the OAuth client: ${String(error)}`;
          } finally {
            credentialButton.disabled = false;
          }
        };

        mcpButton.onclick = async () => {
          mcpButton.disabled = true;
          status.textContent = "Registering the Gmail tools…";
          try {
            const result = await feature.invoke("register-mcp", {});
            status.textContent = result.message;
            await render();
          } catch (error) {
            status.textContent = `Could not register: ${String(error)}`;
          } finally {
            mcpButton.disabled = false;
          }
        };

        guideBox.addEventListener("toggle", async () => {
          if (!guideBox.open || guideBody.textContent) return;
          guideBody.textContent = "Loading setup steps…";
          try {
            const guide = await feature.invoke("setup-guide", { email: currentEmail() || "name@example.com" });
            guideBody.textContent = guide.guide;
          } catch (error) {
            guideBody.textContent = `Could not load the guide: ${String(error)}`;
          }
        });

        section.append(
          heading,
          intro,
          checklist,
          credentialBox,
          guideBox,
          form,
          flow,
          mcpBox,
          list,
          diagnostics,
          status,
        );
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
