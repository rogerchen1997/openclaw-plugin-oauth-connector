# OAuth 连接管理 (oauth-connector)

在 OpenClaw 的 Control UI 里查看、绑定和断开 MCP server 的共享 OAuth 账号连接。

## 功能

- 列出所有支持共享 OAuth 登录的 MCP server 及其连接状态
- 一键生成授权链接（不会出现在对话记录里）
- 粘贴浏览器回调链接即可完成绑定 —— **不需要公网域名**
- 断开连接，��除该 server 的保存凭据

## 为什么需要手动粘贴

OAuth provider 会把回调地址固定注册为 `http://127.0.0.1:18789/oauth/mcp/callback`。
在手机或笔记本上完成授权时，浏览器会跳回**你自己设备**的 127.0.0.1，而不是运行
OpenClaw 的那台机器。把地址栏里的完整链接粘贴回面板，Gateway 就能完成换 token。

如果你给 Gateway 配置了 `gateway.publicOrigin`（公网 HTTPS 域名），浏览器就能直接
回调成功，届时面板的引导依然适用。

## 凭据保存在哪

Gateway 自己的 SQLite 状态库（`<state-dir>/state/openclaw.sqlite` 的
`mcp_oauth_stores` 表）。本插件**不持有任何令牌**，只负责驱动 Gateway 的
`mcp.authLogin` / `mcp.authLogout` 方法并呈现结果。

## 使用

1. 在 OpenClaw 的 Control UI 侧边栏打开「OAuth 连接」
2. 找到目标 server，点「连接」
3. 复制授权链接到浏览器打开并登录
4. 授权后浏览器跳到一个打不开的页面 —— 这是正常的
5. 复制地址栏完整链接，粘贴回面板，点「完成连接」

## 安装

```bash
openclaw plugins install <publisher>/oauth-connector
```

## 安全

- 状态读取需要 `operator.read`
- 发起授权 / 完成绑定 / 断开连接需要 `operator.write`
- 授权链接只出现在面板里，不写入模型对话
