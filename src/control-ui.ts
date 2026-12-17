import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import "./control-ui.css";

type GogState = "authorized" | "needs-setup" | "not-authorized";

const STATE_LABEL: Record<string, string> = {
  authorized: "已连接",
  "needs-setup": "缺少 OAuth 客户端",
  "not-authorized": "未授权",
};

const STATE_HINT: Record<string, string> = {
  authorized: "刷新令牌已保存在本机，令牌会自动续期。",
  "needs-setup": "还没有保存 OAuth 客户端凭据，先执行 gog auth credentials set。",
  "not-authorized": "这个账号还没有授权令牌。",
};

export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({
      id: "oauth-connections",
      label: "OAuth 连接",
      page: { id: "oauth-connections" },
      icon: "plug",
    });

    host.ui.registerPage({
      id: "oauth-connections",
      label: "OAuth 连接",
      mount(container, context) {
        const feature = createFeatureClient(contract, context.host);
        const section = document.createElement("section");
        section.className = "oauth-connector-page";

        const heading = document.createElement("h1");
        heading.textContent = "OAuth 连接";
        const intro = document.createElement("p");
        intro.className = "oauth-connector-intro";
        intro.textContent =
          "管理 Google Workspace（gog CLI）的 OAuth 授权，并查看它是否已注册为 OpenClaw 的 MCP server。授权链接只显示在这里，不会写入对话记录。";

        const form = document.createElement("div");
        form.className = "oauth-connector-form";

        const accountSelect = document.createElement("select");
        accountSelect.setAttribute("aria-label", "Google 账号");
        const emailInput = document.createElement("input");
        emailInput.type = "email";
        emailInput.placeholder = "your@gmail.com";
        emailInput.setAttribute("aria-label", "Google 账号邮箱");
        const connectButton = document.createElement("button");
        connectButton.type = "button";
        connectButton.textContent = "连接";

        const swapButton = document.createElement("button");
        swapButton.type = "button";
        swapButton.className = "is-secondary";
        swapButton.textContent = "换一个账号";
        swapButton.hidden = true;

        form.append(accountSelect, emailInput, connectButton, swapButton);

        const guideBox = document.createElement("details");
        guideBox.className = "oauth-connector-guide";
        const guideSummary = document.createElement("summary");
        guideSummary.textContent = "还没有 OAuth 客户端？点这里看设置步骤";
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
            if (!selected && options.length > 0) accountSelect.value = options[0]!;
          }
          swapButton.hidden = options.length === 0;
        };

        const render = async () => {
          if (disposed || context.signal.aborted) return;
          try {
            const report = await feature.invoke("status", {});
            if (disposed || context.signal.aborted) return;

            knownEmails = report.connections.map((entry) => entry.email);
            syncAccountControls();

            list.replaceChildren();
            const summary = document.createElement("div");
            summary.className = "oauth-connector-card";
            const summaryHead = document.createElement("header");
            const summaryTitle = document.createElement("h2");
            summaryTitle.textContent = "gog (Google Workspace CLI)";
            const authorized = report.connections.some((entry) => entry.state === "authorized");
            const badge = document.createElement("span");
            badge.className = `oauth-connector-badge is-${authorized ? "authorized" : "requires-authorization"}`;
            badge.textContent = !report.gogAvailable
              ? "未安装"
              : authorized
                ? "已连接"
                : report.clientConfigured
                  ? "未授权"
                  : "缺少客户端";
            summaryHead.append(summaryTitle, badge);

            const summaryHint = document.createElement("p");
            summaryHint.className = "oauth-connector-hint";
            summaryHint.textContent = authorized
              ? `已授权账号：${report.connections
                  .filter((entry) => entry.state === "authorized")
                  .map((entry) => entry.email)
                  .join("、")}`
              : report.clientConfigured
                ? "客户端凭据已保存，但还没有账号完成授权。"
                : "先在 Google Cloud Console 创建 OAuth 客户端，再执行 gog auth credentials set。";

            const mcpRow = document.createElement("p");
            mcpRow.className = "oauth-connector-hint";
            mcpRow.textContent = report.mcpRegistered
              ? "已注册为 OpenClaw MCP server，工具可直接使用。"
              : "尚未注册为 MCP server，授权后需要在 mcp.servers 里配置 gog mcp。";

            summary.append(summaryHead, summaryHint, mcpRow);
            list.append(summary);

            diagnostics.replaceChildren();
            for (const hint of report.diagnostics) {
              const row = document.createElement("p");
              row.className = "oauth-connector-diagnostic";
              row.textContent = hint;
              diagnostics.append(row);
            }

            for (const connection of report.connections) {
              list.append(renderAccount(connection.email, connection.state as GogState));
            }
          } catch (error) {
            if (disposed || context.signal.aborted) return;
            status.textContent = `读取状态失败：${String(error)}`;
          }
        };

        const renderAccount = (email: string, state: GogState) => {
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
          const actions = document.createElement("div");
          actions.className = "oauth-connector-actions";
          const disconnect = document.createElement("button");
          disconnect.type = "button";
          disconnect.className = "is-secondary";
          disconnect.textContent = "断开";
          disconnect.disabled = state !== "authorized";
          disconnect.onclick = async () => {
            disconnect.disabled = true;
            status.textContent = "";
            try {
              const result = await feature.invoke("disconnect", { email });
              status.textContent = result.disconnected ? `${email} 已断开。` : `断开失败：${email}`;
              await render();
            } catch (error) {
              status.textContent = `断开失败：${String(error)}`;
              disconnect.disabled = false;
            }
          };
          actions.append(disconnect);
          card.append(head, hint, actions);
          return card;
        };

        const openFlow = async () => {
          const email = currentEmail();
          if (!email) {
            status.textContent = "请先填写 Google 账号邮箱。";
            return;
          }
          connectButton.disabled = true;
          status.textContent = "";
          flow.replaceChildren();
          try {
            const link = await feature.invoke("start", { email });
            if (disposed || context.signal.aborted) return;
            if (link.status === "authorized") {
              status.textContent = `${email} 已完成授权。`;
              await render();
              connectButton.disabled = false;
              return;
            }
            if (link.status === "expired") {
              status.textContent = "授权链接已过期，请重新点击「连接」。";
              connectButton.disabled = false;
              return;
            }

            const steps = document.createElement("ol");
            steps.className = "oauth-connector-steps";
            const stepOne = document.createElement("li");
            stepOne.textContent = "在手机或电脑浏览器中打开下面的链接，登录并同意授权。";
            const stepTwo = document.createElement("li");
            stepTwo.textContent = "授权后浏览器会跳到一个打不开的页面，这是正常的。";
            const stepThree = document.createElement("li");
            stepThree.textContent = "复制地址栏里的完整链接，粘贴到下面的输入框。";
            steps.append(stepOne, stepTwo, stepThree);

            const linkBox = document.createElement("div");
            linkBox.className = "oauth-connector-link";
            const anchor = document.createElement("a");
            anchor.href = link.authorizationUrl;
            anchor.target = "_blank";
            anchor.rel = "noopener noreferrer";
            anchor.textContent = "打开授权链接";
            const copyButton = document.createElement("button");
            copyButton.type = "button";
            copyButton.className = "is-secondary";
            copyButton.textContent = "复制链接";
            copyButton.onclick = async () => {
              try {
                await navigator.clipboard.writeText(link.authorizationUrl);
                status.textContent = "授权链接已复制。";
              } catch {
                status.textContent = "复制失败，请手动选中链接复制。";
              }
            };
            const raw = document.createElement("code");
            raw.className = "oauth-connector-raw";
            raw.textContent = link.authorizationUrl;
            linkBox.append(anchor, copyButton, raw);

            const input = document.createElement("input");
            input.type = "text";
            input.placeholder = "粘贴浏览器地址栏的完整回调链接";
            input.setAttribute("aria-label", "回调链接");

            const submit = document.createElement("button");
            submit.type = "button";
            submit.textContent = "完成连接";
            submit.onclick = async () => {
              submit.disabled = true;
              status.textContent = "";
              try {
                const done = await feature.invoke("complete", { email, authUrl: input.value.trim() });
                status.textContent = done.authorized ? `${email} 授权成功。` : `授权未完成：${done.message}`;
                await render();
              } catch (error) {
                status.textContent = `完成连接失败：${String(error)}`;
              } finally {
                submit.disabled = false;
              }
            };

            const cancel = document.createElement("button");
            cancel.type = "button";
            cancel.className = "is-secondary";
            cancel.textContent = "取消";
            cancel.onclick = () => {
              flow.replaceChildren();
              connectButton.disabled = false;
            };

            flow.append(steps, linkBox, input, submit, cancel);
          } catch (error) {
            status.textContent = `生成授权链接失败：${String(error)}`;
          } finally {
            connectButton.disabled = false;
          }
        };

        connectButton.onclick = () => void openFlow();

        swapButton.onclick = () => {
          const usingSelect = !accountSelect.hidden;
          accountSelect.hidden = usingSelect;
          emailInput.hidden = !usingSelect;
          if (usingSelect) emailInput.value = accountSelect.value;
          else emailInput.value = accountSelect.value;
          swapButton.textContent = usingSelect ? "换一个账号" : "从已有账号选";
        };

        guideBox.addEventListener("toggle", async () => {
          if (!guideBox.open || guideBody.textContent) return;
          const email = currentEmail();
          if (!email) {
            guideBody.textContent = "请先在上方填写 Google 账号邮箱。";
            return;
          }
          guideBody.textContent = "正在获取设置步骤…";
          try {
            const guide = await feature.invoke("setup-guide", { email });
            guideBody.textContent = guide.guide;
          } catch (error) {
            guideBody.textContent = `获取失败：${String(error)}`;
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
