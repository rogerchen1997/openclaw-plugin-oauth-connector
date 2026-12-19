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

/**
 * Validate pasted `client_secret.json` content before handing it to gog.
 *
 * gog accepts the downloaded shape (`{"installed": {...}}` or `{"web": {...}}`)
 * and also the flattened shape it writes back after storing. Anything else it
 * rejects with `invalid credentials.json (expected installed/web client_id and
 * client_secret)`, which is not actionable for someone pasting a file.
 */
export function parseClientSecret(
  text: string,
): { ok: true; clientId: string } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste the contents of client_secret.json first." };
  }

  const parsed = safeParse(trimmed);
  if (!parsed) {
    return {
      ok: false,
      error:
        "That is not valid JSON. Open the downloaded client_secret.json in a text editor and copy the whole file, including the surrounding { } braces.",
    };
  }

  // gog reads installed/web, and writes back a flattened client_id/client_secret.
  const container = asRecord(parsed.installed) ?? asRecord(parsed.web) ?? parsed;
  const clientId = container.client_id;
  const clientSecret = container.client_secret;

  if (typeof clientId !== "string" || !clientId.trim()) {
    return {
      ok: false,
      error:
        'No client_id found. Make sure you downloaded an OAuth client of type "Desktop app" — the JSON should contain an "installed" section with client_id and client_secret.',
    };
  }
  if (typeof clientSecret !== "string" || !clientSecret.trim()) {
    return {
      ok: false,
      error:
        'No client_secret found. Make sure you copied the complete file — the "client_secret" value is a long string, not the shorter client_id.',
    };
  }

  return { ok: true, clientId: clientId.trim() };
}

/**
 * Translate gog's raw failure text into something the operator can act on.
 *
 * Returns null when the text is not one of the known failures, so callers can
 * fall back to showing gog's own output rather than swallowing an unknown error.
 */
export function describeGogFailure(text: string): string | null {
  const combined = text ?? "";

  if (/keyring connection timed out|D-Bus SecretService|secret service/i.test(combined)) {
    return (
      "gog could not reach the system keyring to store the credential. " +
      "Set GOG_KEYRING_BACKEND=file and GOG_KEYRING_PASSWORD=<a password of your choice> in your shell profile (~/.profile), then reload this page and try again."
    );
  }

  if (/keyring.*(is locked|locked)/i.test(combined)) {
    return "The system keyring is locked. Unlock it (or sign in to the desktop session) and try again.";
  }

  if (/no oauth client credentials stored|no credentials stored|not configured/i.test(combined)) {
    return "No OAuth client is stored yet. Complete the earlier step first.";
  }

  if (/secret not found in keyring|refresh token missing/i.test(combined)) {
    return "That account has no stored token yet. Run the connect step for it first.";
  }

  if (/manual auth state missing/i.test(combined)) {
    return "This sign-in link is no longer valid. Click Connect again to get a fresh one.";
  }

  if (/missing state in redirect url/i.test(combined)) {
    return (
      "That URL is missing the state parameter. Copy the complete URL from the browser address bar — " +
      "it should contain both ?code=... and &state=..."
    );
  }

  if (/no code found in url/i.test(combined)) {
    return (
      "That URL has no authorization code. If Google showed an error page, the usual cause is that the account " +
      "is not listed under Test users on the OAuth consent screen — add it there, then try again."
    );
  }

  if (/access_denied/i.test(combined)) {
    return (
      "Google refused the request (access_denied). If the app is still in Testing, add your account to " +
      "Test users under APIs & Services → OAuth consent screen, then try again."
    );
  }

  return null;
}

export function requireEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim() : "";
  if (!email || !email.includes("@")) throw new Error("A valid Google account email is required.");
  return email;
}

/** A normalized view of one gog account entry. */
export type GogAccount = {
  email: string;
  /** Whether a usable refresh token is stored for this account. */
  tokenStored: boolean;
  /** Services the stored token covers, e.g. ["gmail"]. */
  services: string[];
  /** OAuth scopes granted to the stored token. */
  scopes: string[];
};

function readStringArray(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

/**
 * Decide whether an account entry holds a usable refresh token.
 *
 * gog reports the credential kind in `auth` (e.g. "oauth"). An account listed
 * without one is assumed to have a token, since older gog builds omit the
 * field entirely. An explicit false-y flag always wins.
 */
function hasRefreshToken(record: Record<string, unknown>): boolean {
  const explicit = record.hasRefreshToken ?? record.refreshTokenStored ?? record.authorized;
  if (explicit === false) return false;
  const auth = record.auth;
  if (typeof auth === "string") return auth.toLowerCase() === "oauth";
  return true;
}

/**
 * Parse `gog auth list --json` output into normalized accounts.
 *
 * The real output shape is `{ "accounts": [{ email, subject, client, services,
 * scopes, created_at, auth }] }`. Plain (non-JSON) mode prints one account per
 * line, which is handled by the text fallback.
 */
export function parseAccountDetails(stdout: string): GogAccount[] {
  const accounts = new Map<string, GogAccount>();
  const trimmedAll = stdout.trim();

  if (trimmedAll.startsWith("{")) {
    const parsed = safeParse(trimmedAll);
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    for (const entry of list) {
      const record = asRecord(entry);
      const email = record?.email ?? record?.account;
      if (typeof email !== "string" || !email.includes("@")) continue;
      const key = email.trim();
      accounts.set(key, {
        email: key,
        tokenStored: hasRefreshToken(record!),
        services: readStringArray(record!, "services"),
        scopes: readStringArray(record!, "scopes"),
      });
    }
    if (accounts.size > 0) return [...accounts.values()];
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const json = safeParse(trimmed);
      const email = json?.email ?? json?.account;
      if (typeof email === "string" && email.includes("@")) {
        const key = email.trim();
        accounts.set(key, {
          email: key,
          tokenStored: hasRefreshToken(json!),
          services: readStringArray(json!, "services"),
          scopes: readStringArray(json!, "scopes"),
        });
        continue;
      }
    }
    const match = trimmed.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
    if (match) {
      const key = match[0];
      if (!accounts.has(key)) {
        accounts.set(key, { email: key, tokenStored: true, services: [], scopes: [] });
      }
    }
  }

  return [...accounts.values()];
}

/** gog auth list --json returns { accounts: [...] }; plain mode prints one per line. */
export function parseAccounts(stdout: string): string[] {
  return parseAccountDetails(stdout).map((account) => account.email);
}

/** Which accounts hold a usable refresh token. */
export function parseTokenHolders(stdout: string): Set<string> {
  const holders = new Set<string>();
  for (const account of parseAccountDetails(stdout)) {
    if (account.tokenStored) holders.add(account.email);
  }
  return holders;
}

/**
 * Parse `gog auth services` output into service names.
 *
 * The command prints a table whose first column is the service name, e.g.
 * `gmail          true   Gmail API   https://...`. Rows are skipped when the
 * first column is a header ("SERVICE") or when the service is not usable for
 * user accounts.
 */
export function parseServices(stdout: string): string[] {
  const services: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-z][a-z0-9_-]*)\s+(true|false)\b/i);
    if (!match) continue;
    const name = match[1]!.toLowerCase();
    if (name === "service") continue;
    if (!services.includes(name)) services.push(name);
  }
  return services;
}

/**
 * `gog auth setup` prints tab-separated `key<TAB>value` lines. Turn them into
 * a numbered checklist, and add the Cloud Console detail the CLI leaves out.
 *
 * The account address is no longer interpolated: connecting now happens in this
 * panel rather than through `gog auth add`, so the checklist must not tell the
 * operator to run a command they no longer need.
 */
export function formatSetupGuide(raw: string, _email?: string): string {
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
    const value = match[2]!.trim();
    if (/^next_/i.test(key)) steps.push(value);
    else if (key === "services" || key === "apis") facts.push(`${key}: ${value}`);
  }

  const checklist = [
    "Create or select a project in Google Cloud Console",
    "APIs & Services → Library → enable the Gmail API",
    "APIs & Services → OAuth consent screen → External → fill in the app name and your email",
    "Add your Google account to Test users (otherwise the app is rejected while in Testing)",
    "Credentials → Create Credentials → OAuth client ID → Application type: Desktop app",
    "Download client_secret.json",
    "Open that file in a text editor, copy its whole contents, and paste them into this page",
    "Enter your email address above and click Connect, then paste the callback URL back",
  ];

  const parts: string[] = [];
  if (facts.length > 0) parts.push(facts.join("\n"), "");
  if (steps.length > 0) {
    parts.push(steps.map((step, index) => `${index + 1}. ${step}`).join("\n"), "");
  }
  parts.push(
    "If anything above is missing detail, work through the Cloud Console in this order:",
    checklist.map((step, index) => `${index + 1}. ${step}`).join("\n"),
  );
  return parts.join("\n");
}
