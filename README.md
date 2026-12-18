# OAuth 连接管理 (oauth-connector)

在 OpenClaw 的 Control UI 里管理 Google Workspace（通过 `gog` CLI）的 OAuth 授权，
并查看它是否已注册为 OpenClaw 的 MCP server。

## 开发目录已迁移（2026-12-18）

源码目录现在是 **`~/.openclaw/workspace-coding-agent/oauth-connector/`**（本目录）。

Gateway 仍然从 `~/.openclaw/extensions/oauth-connector/` 加载全局插件，所以那一边
保留一份**薄壳**（`openclaw.plugin.json` + `package.json` + `README.md` + `dist/`）。

改完代码后必须把构建产物同步过去，否则 Gateway 跑的还是旧代码：

```bash
npm run build          # tsc + plugins build + 清理陈旧 bundle
./scripts/sync-runtime.sh   # 构建 + 同步到 ~/.openclaw/extensions/oauth-connector/
openclaw plugins reload oauth-connector
```

只改运行时产物、不想重新构建时用 `./scripts/sync-runtime.sh --no-build`。

> 注意：`openclaw plugins reload` 在 Gateway 运行时可用；`openclaw mcp probe/doctor`
> 这类命令需要**离线独占** state ownership，Gateway 运行时会被拒（E-087/E-088）。

## 为什么不用 composio

`gog`（Google Workspace CLI）直接对接 Google API：

- 授权只跳一次 Google，不经第三方中间层的登录页 + 连接页
- 刷新令牌存在本机 **GNOME Keyring**，不落盘
- `gog mcp` 可直接作为 **stdio MCP server** 运行，`--gmail-no-send` 天然禁止发信

## 功能

- 显示 OAuth 客户端凭据是否已配置、哪些账号已授权
- 一键生成授权链接（不会出现在对话记录里）
- 粘贴浏览器回调链接完成授权 —— **不需要公网域名**
- 断开连接（删除本机保存的刷新令牌）

## 为什么需要手动粘贴

Google 把回调地址固定注册为 `http://localhost:<port>`。在手机或笔记本上完成授权时，
浏览器会跳回**你自己设备**的 localhost，而不是运行 OpenClaw 的那台机器。
把地址栏里的完整链接粘贴回面板，CLI 就能用授权码换取刷新令牌。

## 首次使用

1. 在 Google Cloud Console 创建项目并启用 Gmail API
2. 配置 OAuth consent screen（External + 把自己的账号加进 Test users）
3. 创建 **Desktop app** 类型的 OAuth client，下载 `client_secret.json`
4. 执行 `gog auth credentials set /path/to/client_secret.json`
5. 回到面板填邮箱 → 点「连接」→ 在浏览器授权 → 粘贴回调链接

## 作为 MCP server 使用

```bash
openclaw mcp set gog-gmail '{
  "command": "gog",
  "args": ["mcp", "--allow-tool", "gmail.*", "--gmail-no-send"]
}'
```

提供 `gmail_search`、`gmail_get_message`、`gmail_get_thread`、`gmail_get_draft`、
`gmail_list_drafts`、`gmail_list_labels` 六个工具。

## 测试

```bash
npm test
```

覆盖三类：

- **纯函数**（`src/core.ts`）：gog 输出解析、授权引导格式化、shell 环境变量解析
- **行为**（`test/plugin.test.ts`）：用假的 gog CLI 驱动完整流程（授权、绑定、断开、诊断）
- **发布守卫**（`test/package.test.ts`）：包名与插件 id 一致、无凭据/个人路径泄漏、manifest 字段完整

依赖注入：插件的 `createHandlers(api, deps)` 接受可替换的 `deps`（exec / fs / env / home），
测试因此不需要真的调用 gog，也不需要改宿主环境。

## 安全

- 状态读取需要 `operator.read`
- 发起授权 / 完成绑定 / 断开连接需要 `operator.write`
- 授权链接只出现在面板里，不写入模型对话
- 本插件**不持有任何令牌**，只调用 gog CLI 并呈现其结果

## 安装

```bash
openclaw plugins install <publisher>/oauth-connector
```
