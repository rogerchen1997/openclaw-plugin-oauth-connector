/**
 * Pure helpers for the OAuth connector.
 *
 * Everything here is side-effect free and exported so it can be unit tested
 * without touching the filesystem, the environment, or the gog CLI.
 */

/** Parse `export KEY=value` / `KEY=value` lines, honouring quotes. */
export function parseExportLines(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (!key.startsWith("GOG_")) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** JSON.parse that returns undefined instead of throwing on malformed input. */
function safeParse(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function requireEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim() : "";
  if (!email || !email.includes("@")) throw new Error("A valid Google account email is required.");
  return email;
}

/** gog auth list --json returns { accounts: [...] }; plain mode prints one per line. */
export function parseAccounts(stdout: string): string[] {
  const accounts = new Set<string>();

  const trimmedAll = stdout.trim();
  if (trimmedAll.startsWith("{")) {
    const parsed = safeParse(trimmedAll);
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    for (const entry of list) {
      const record = asRecord(entry);
      const email = record?.email ?? record?.account;
      if (typeof email === "string" && email.includes("@")) accounts.add(email.trim());
    }
    if (accounts.size > 0) return [...accounts];
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const json = safeParse(trimmed);
      const candidate = json?.email ?? json?.account;
      if (typeof candidate === "string" && candidate.includes("@")) {
        accounts.add(candidate.trim());
        continue;
      }
    }
    const match = trimmed.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (match) accounts.add(match[0]);
  }

  return [...accounts];
}

/** Which accounts hold a usable refresh token. */
export function parseTokenHolders(stdout: string): Set<string> {
  const holders = new Set<string>();

  const trimmedAll = stdout.trim();
  if (trimmedAll.startsWith("{")) {
    const parsed = safeParse(trimmedAll);
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    for (const entry of list) {
      const record = asRecord(entry);
      const email = record?.email ?? record?.account;
      if (typeof email !== "string" || !email.includes("@")) continue;
      // gog reports the credential kind in `auth` (e.g. "oauth"). An account
      // listed without one has no usable refresh token.
      const auth = record?.auth;
      const hasToken =
        record?.hasRefreshToken ?? record?.refreshTokenStored ?? (auth === undefined ? true : auth === "oauth");
      if (hasToken) holders.add(email.trim());
    }
    if (list.length > 0) return holders;
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const json = safeParse(trimmed);
      const email = json?.email ?? json?.account;
      const hasToken = json?.hasRefreshToken ?? json?.refreshTokenStored ?? json?.authorized;
      if (typeof email === "string" && email.includes("@") && hasToken !== false) holders.add(email.trim());
      continue;
    }
    const match = trimmed.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (match) holders.add(match[0]);
  }

  return holders;
}

/**
 * `gog auth setup` prints tab-separated `key<TAB>value` lines. Turn them into a
 * numbered checklist, and add the Cloud Console detail the CLI leaves out.
 */
export function formatSetupGuide(raw: string, email: string): string {
  const steps: string[] = [];
  const facts: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-z0-9_]+)\t+(.*)$/i);
    if (!match) {
      if (/^next_\d+$/i.test(trimmed.split(/\s+/)[0] ?? "")) steps.push(trimmed.replace(/^next_\d+\s*/i, ""));
      continue;
    }
    const key = match[1];
    const value = match[2].trim();
    if (/^next_/i.test(key)) steps.push(value);
    else if (key === "services" || key === "apis") facts.push(`${key}: ${value}`);
  }

  const checklist = [
    "在 Google Cloud Console 新建或选中一个项目",
    "APIs & Services → Library → 启用 Gmail API（以及你需要的其它 API）",
    "APIs & Services → OAuth consent screen → External → 填写 App 名称与邮箱",
    "把你的 Google 账号加入 Test users（应用处于 Testing 时否则会被拒）",
    "Credentials → Create Credentials → OAuth client ID → Application type 选 Desktop app",
    "下载 client_secret.json 并放到这台机器上",
    "执行 gog auth credentials set /path/to/client_secret.json",
    `执行 gog auth add ${email} --services gmail`,
    "回到本页，填写邮箱并点「连接」",
  ];

  const parts: string[] = [];
  if (facts.length > 0) parts.push(facts.join("\n"), "");
  if (steps.length > 0) {
    parts.push(steps.map((step, index) => `${index + 1}. ${step}`).join("\n"), "");
  }
  parts.push(
    "如果上面缺少细节，按以下顺序在控制台操作：",
    checklist.map((step, index) => `${index + 1}. ${step}`).join("\n"),
  );
  return parts.join("\n");
}
