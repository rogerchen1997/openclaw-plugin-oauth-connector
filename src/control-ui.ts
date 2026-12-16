import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import "./control-ui.css";

type ConnectionState = "authorized" | "requires-authorization" | "pending-authorization" | "unauthenticated";

const STATE_LABEL: Record<string, string> = {
  authorized: "已连接",
  "requires-authorization": "需要授权",
  "pending-authorization": "授权中",
  unauthenticated: "未配置共享登录",
};

const STATE_HINT: Record<string, string> = {
  authorized: "凭据已保存，令牌由 Gateway 自动刷新。",
  "requires-authorization": "需要重新走一次授权流程。",
  "pending-authorization": "已生成授权链接，等待你完成授权。",
  unauthenticated: "该 server 没有配置共享 OAuth 登录，无法在此绑定。",
};

function isAuthorized(state: string): boolean {
  return state === "authorized";
}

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
          "查看并管理 MCP server 的共享 OAuth 账号连接。授权链接只会显示在这里，不会写入对话记录。";

        const list = document.createElement("div");
        list.className = "oauth-connector-list";

        const status = document.createElement("output");
        status.className = "oauth-connector-status";
        status.setAttribute("aria-live", "polite");

        let disposed = false;

        const refresh = async () => {
          if (disposed || context.signal.aborted) return;
          try {
            const report = await feature.invoke("connections", {});
            if (disposed || context.signal.aborted) return;
            list.replaceChildren();
            if (report.servers.length === 0) {
              const empty = document.createElement("p");
              empty.className = "oauth-connector-empty";
              empty.textContent = "没有配置共享 OAuth 登录的 MCP server。";
              list.append(empty);
              return;
            }
            for (const connection of report.servers) {
              list.append(renderConnection(connection.serverName, connection.state as ConnectionState));
            }
          } catch (error) {
            if (disposed || context.signal.aborted) return;
            status.textContent = `读取连接状态失败：${String(error)}`;
          }
        };

        const renderConnection = (serverName: string, state: ConnectionState) => {
          const card = document.createElement("article");
          card.className = "oauth-connector-card";

          const head = document.createElement("header");
          const title = document.createElement("h2");
          title.textContent = serverName;
          const badge = document.createElement("span");
          badge.className = `oauth-connector-badge is-${state}`;
          badge.textContent = STATE_LABEL[state] ?? state;
          head.append(title, badge);

          const hint = document.createElement("p");
          hint.className = "oauth-connector-hint";
          hint.textContent = STATE_HINT[state] ?? "";

          const actions = document.createElement("div");
          actions.className = "oauth-connector-actions";

          const connect = document.createElement("button");
          connect.type = "button";
          connect.textContent = isAuthorized(state) ? "重新授权" : "连接";
          connect.onclick = () => openFlow(serverName, connect);

          const disconnect = document.createElement("button");
          disconnect.type = "button";
          disconnect.className = "is-secondary";
          disconnect.textContent = "断开";
          disconnect.disabled = !isAuthorized(state);
          disconnect.onclick = async () => {
            disconnect.disabled = true;
            status.textContent = "";
            try {
              await feature.invoke("disconnect", { serverName });
              status.textContent = `${serverName} 已断开。`;
              await refresh();
            } catch (error) {
              status.textContent = `断开失败：${String(error)}`;
              disconnect.disabled = false;
            }
          };

          actions.append(connect, disconnect);
          card.append(head, hint, actions);
          return card;
        };

        const openFlow = async (serverName: string, trigger: HTMLButtonElement) => {
          trigger.disabled = true;
          status.textContent = "";
          const panel = document.createElement("div");
          panel.className = "oauth-connector-flow";

          try {
            const link = await feature.invoke("start", { serverName });
            if (disposed || context.signal.aborted) return;
            if (link.status === "authorized") {
              status.textContent = `${serverName} 已完成授权。`;
              await refresh();
              trigger.disabled = false;
              return;
            }
            if (link.status === "expired") {
              status.textContent = "授权链接已过期，请重新点击「连接」。";
              trigger.disabled = false;
              return;
            }

            const steps = document.createElement("ol");
            steps.className = "oauth-connector-steps";
            const stepOne = document.createElement("li");
            stepOne.textContent = "在浏览器中打开下面的授权链接并登录。";
            const stepTwo = document.createElement("li");
            stepTwo.textContent = "授权完成后浏览器会跳到一个无法打开的页面，这是正常的。";
            const stepThree = document.createElement("li");
            stepThree.textContent = "复制地址栏里的完整链接，粘贴到下面的输入框。";
            steps.append(stepOne, stepTwo, stepThree);

            const linkBox = document.createElement("div");
            linkBox.className = "oauth-connector-link";
            const anchor = document.createElement("a");
            anchor.href = link.authorizationUrl ?? "#";
            anchor.target = "_blank";
            anchor.rel = "noopener noreferrer";
            anchor.textContent = "打开授权链接";
            const copyButton = document.createElement("button");
            copyButton.type = "button";
            copyButton.className = "is-secondary";
            copyButton.textContent = "复制链接";
            copyButton.onclick = async () => {
              try {
                await navigator.clipboard.writeText(link.authorizationUrl ?? "");
                status.textContent = "授权链接已复制。";
              } catch {
                status.textContent = "复制失败，请手动选中链接复制。";
              }
            };
            const raw = document.createElement("code");
            raw.className = "oauth-connector-raw";
            raw.textContent = link.authorizationUrl ?? "";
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
                const done = await feature.invoke("complete", { serverName, callbackUrl: input.value.trim() });
                if (done.status === "authorized") {
                  status.textContent = `${serverName} 已连接。`;
                } else {
                  status.textContent = "授权未完成，请确认链接完整后重试。";
                }
                await refresh();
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
              panel.remove();
              trigger.disabled = false;
            };

            panel.append(steps, linkBox, input, submit, cancel);
            cardHolder.append(panel);
            trigger.disabled = false;
          } catch (error) {
            status.textContent = `生成授权链接失败：${String(error)}`;
            trigger.disabled = false;
          }
        };

        // The flow panel is appended next to the card that triggered it.
        const cardHolder = document.createElement("div");

        section.append(heading, intro, list, cardHolder, status);
        container.append(section);
        void refresh();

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
