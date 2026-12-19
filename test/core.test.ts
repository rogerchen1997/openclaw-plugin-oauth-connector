import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  parseExportLines,
  asRecord,
  requireEmail,
  parseAccounts,
  parseTokenHolders,
  parseAccountDetails,
  parseServices,
  formatSetupGuide,
  parseClientSecret,
  describeGogFailure,
} from "../src/core.ts";

describe("parseExportLines", () => {
  test("reads plain KEY=value lines", () => {
    const out = parseExportLines("GOG_KEYRING_BACKEND=file\nGOG_ACCOUNT=a@b.com");
    assert.equal(out.GOG_KEYRING_BACKEND, "file");
    assert.equal(out.GOG_ACCOUNT, "a@b.com");
  });

  test("reads export-prefixed lines", () => {
    const out = parseExportLines('export GOG_KEYRING_BACKEND="file"');
    assert.equal(out.GOG_KEYRING_BACKEND, "file");
  });

  test("strips single quotes", () => {
    assert.equal(parseExportLines("export GOG_KEYRING_PASSWORD='s3cret'").GOG_KEYRING_PASSWORD, "s3cret");
  });

  test("ignores non-GOG variables", () => {
    const out = parseExportLines("PATH=/usr/bin\nHOME=/root");
    assert.equal(Object.keys(out).length, 0);
  });

  test("ignores comments and blank lines", () => {
    const out = parseExportLines("# comment\n\nGOG_KEYRING_BACKEND=file\n");
    assert.deepEqual(Object.keys(out), ["GOG_KEYRING_BACKEND"]);
  });

  test("keeps values containing spaces and slashes", () => {
    const out = parseExportLines("GOG_KEYRING_PASSWORD=/a b/c=d");
    assert.equal(out.GOG_KEYRING_PASSWORD, "/a b/c=d");
  });

  test("last assignment wins", () => {
    const out = parseExportLines("GOG_ACCOUNT=a@b.com\nGOG_ACCOUNT=c@d.com");
    assert.equal(out.GOG_ACCOUNT, "c@d.com");
  });

  test("returns empty object for empty input", () => {
    assert.deepEqual(parseExportLines(""), {});
  });
});

describe("asRecord", () => {
  test("passes through plain objects", () => {
    assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
  });

  test("rejects null and non-objects", () => {
    assert.equal(asRecord(null), undefined);
    assert.equal(asRecord("str"), undefined);
    assert.equal(asRecord(42), undefined);
    assert.equal(asRecord(undefined), undefined);
  });
});

describe("requireEmail", () => {
  test("trims and accepts a valid address", () => {
    assert.equal(requireEmail("  a@b.com "), "a@b.com");
  });

  test("rejects empty input", () => {
    assert.throws(() => requireEmail(""), /valid Google account email/);
  });

  test("rejects a value without @", () => {
    assert.throws(() => requireEmail("nope"), /valid Google account email/);
  });

  test("rejects non-strings", () => {
    assert.throws(() => requireEmail(null), /valid Google account email/);
    assert.throws(() => requireEmail(123), /valid Google account email/);
  });
});

describe("parseAccounts", () => {
  test("reads the JSON wrapper shape gog uses", () => {
    const stdout = JSON.stringify({
      accounts: [
        { email: "one@example.com", auth: "oauth" },
        { email: "two@example.com", auth: "oauth" },
      ],
    });
    assert.deepEqual(parseAccounts(stdout), ["one@example.com", "two@example.com"]);
  });

  test("handles an empty accounts array", () => {
    assert.deepEqual(parseAccounts(JSON.stringify({ accounts: [] })), []);
  });

  test("falls back to plain one-per-line output", () => {
    const stdout = "alpha@example.com\nbeta@example.com\n";
    assert.deepEqual(parseAccounts(stdout), ["alpha@example.com", "beta@example.com"]);
  });

  test("deduplicates repeated addresses", () => {
    const stdout = "a@b.com\na@b.com\n";
    assert.deepEqual(parseAccounts(stdout), ["a@b.com"]);
  });

  test("ignores entries without an @", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "notanemail" }, { email: "ok@b.com" }] });
    assert.deepEqual(parseAccounts(stdout), ["ok@b.com"]);
  });

  test("does not throw on malformed JSON", () => {
    assert.doesNotThrow(() => parseAccounts("{not json"));
  });
});

describe("parseTokenHolders", () => {
  test("treats auth=oauth as a usable token", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "a@b.com", auth: "oauth" }] });
    assert.ok(parseTokenHolders(stdout).has("a@b.com"));
  });

  test("excludes accounts whose auth is not oauth", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "a@b.com", auth: "basic" }] });
    assert.equal(parseTokenHolders(stdout).has("a@b.com"), false);
  });

  test("treats a missing auth field as a token holder", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "a@b.com" }] });
    assert.ok(parseTokenHolders(stdout).has("a@b.com"));
  });

  test("honours hasRefreshToken when present", () => {
    const stdout = JSON.stringify({
      accounts: [{ email: "a@b.com", auth: "oauth", hasRefreshToken: false }],
    });
    assert.equal(parseTokenHolders(stdout).has("a@b.com"), false);
  });

  test("falls back to plain output", () => {
    const stdout = "x@example.com\ny@example.com\n";
    const holders = parseTokenHolders(stdout);
    assert.ok(holders.has("x@example.com"));
    assert.ok(holders.has("y@example.com"));
  });

  test("returns an empty set for no accounts", () => {
    assert.equal(parseTokenHolders(JSON.stringify({ accounts: [] })).size, 0);
  });
});

describe("parseAccountDetails", () => {
  test("captures services and scopes from the real gog account shape", () => {
    // Real `gog auth list --json` output:
    // { email, subject, client, services, scopes, created_at, auth }
    const stdout = JSON.stringify({
      accounts: [
        {
          email: "a@b.com",
          subject: "123456",
          client: "default",
          services: ["gmail"],
          scopes: ["email", "https://www.googleapis.com/auth/gmail.modify"],
          created_at: "2026-01-01T00:00:00Z",
          auth: "oauth",
        },
      ],
    });
    const [account] = parseAccountDetails(stdout);
    assert.equal(account!.email, "a@b.com");
    assert.equal(account!.tokenStored, true);
    assert.deepEqual(account!.services, ["gmail"]);
    assert.deepEqual(account!.scopes, ["email", "https://www.googleapis.com/auth/gmail.modify"]);
  });

  test("marks a non-oauth account as having no token", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "a@b.com", auth: "none" }] });
    assert.equal(parseAccountDetails(stdout)[0]!.tokenStored, false);
  });

  test("defaults missing services and scopes to empty arrays", () => {
    const stdout = JSON.stringify({ accounts: [{ email: "a@b.com", auth: "oauth" }] });
    const account = parseAccountDetails(stdout)[0]!;
    assert.deepEqual(account.services, []);
    assert.deepEqual(account.scopes, []);
  });

  test("keeps plain-text output working with empty detail arrays", () => {
    const account = parseAccountDetails("a@b.com\n")[0]!;
    assert.equal(account.email, "a@b.com");
    assert.equal(account.tokenStored, true);
    assert.deepEqual(account.services, []);
  });
});

describe("parseServices", () => {
  test("reads service names from the gog auth services table", () => {
    // Real output has a SERVICE header row, then "<name>  <bool>  <api>  <scopes>".
    const stdout = [
      "SERVICE        USER   APIS                                     SCOPES",
      "gmail          true   Gmail API                                https://www.googleapis.com/auth/gmail.modify",
      "calendar       true   Calendar API                             https://www.googleapis.com/auth/calendar",
      "drive          true   Drive API                                https://www.googleapis.com/auth/drive",
    ].join("\n");
    assert.deepEqual(parseServices(stdout), ["gmail", "calendar", "drive"]);
  });

  test("does not treat the SERVICE header as a service", () => {
    const stdout = "SERVICE        USER   APIS\n" + "gmail          true   Gmail API\n";
    assert.ok(!parseServices(stdout).includes("service"));
  });

  test("returns an empty list for empty output", () => {
    assert.deepEqual(parseServices(""), []);
  });
});

describe("parseClientSecret", () => {
  test("accepts the downloaded installed shape", () => {
    const out = parseClientSecret(
      JSON.stringify({ installed: { client_id: "abc.apps.googleusercontent.com", client_secret: "S3cr3t", redirect_uris: ["http://localhost"] } }),
    );
    assert.ok(out.ok);
    if (out.ok) assert.equal(out.clientId, "abc.apps.googleusercontent.com");
  });

  test("accepts the web shape", () => {
    const out = parseClientSecret(JSON.stringify({ web: { client_id: "x", client_secret: "y" } }));
    assert.ok(out.ok);
  });

  test("accepts the flattened shape gog writes back", () => {
    const out = parseClientSecret(JSON.stringify({ client_id: "x", client_secret: "y" }));
    assert.ok(out.ok);
  });

  test("rejects empty input with an actionable message", () => {
    const out = parseClientSecret("  ");
    assert.ok(!out.ok);
    if (!out.ok) assert.match(out.error, /Paste the contents/);
  });

  test("rejects invalid JSON without mentioning a token prefix", () => {
    const out = parseClientSecret("not json");
    assert.ok(!out.ok);
    if (!out.ok) assert.match(out.error, /not valid JSON/);
  });

  test("rejects a JSON blob missing client_secret", () => {
    const out = parseClientSecret(JSON.stringify({ installed: { client_id: "x" } }));
    assert.ok(!out.ok);
    if (!out.ok) assert.match(out.error, /No client_secret found/);
  });
});

describe("describeGogFailure", () => {
  test("translates the keyring timeout into a shell-profile hint", () => {
    const msg = describeGogFailure("keyring connection timed out after 10s (D-Bus SecretService may be unresponsive)");
    assert.ok(msg, "expected a translation");
    assert.match(msg!, /GOG_KEYRING_BACKEND/);
  });

  test("translates access_denied into a Test users hint", () => {
    const msg = describeGogFailure("error=access_denied");
    assert.ok(msg);
    assert.match(msg!, /Test users/);
  });

  test("translates a missing code into a copy-the-full-url hint", () => {
    const msg = describeGogFailure("no code found in URL");
    assert.ok(msg);
    assert.match(msg!, /Test users|authorization code/);
  });

  test("returns null for an unrecognized message", () => {
    assert.equal(describeGogFailure("something entirely new"), null);
  });
});

describe("formatSetupGuide", () => {
  const raw = [
    "status\tguided",
    "services\tgmail,calendar",
    "next_1\tInstall gcloud, or create/select a Google Cloud project manually",
    "next_2\tStore the download with `gog auth credentials /path/to/client_secret.json`",
  ].join("\n");

  test("turns next_N lines into a numbered list", () => {
    const guide = formatSetupGuide(raw, "a@b.com");
    assert.match(guide, /1\. Install gcloud/);
    assert.match(guide, /2\. Store the download/);
  });

  test("includes the service and api facts", () => {
    const guide = formatSetupGuide(raw, "a@b.com");
    assert.match(guide, /services: gmail,calendar/);
  });

  test("always appends the full Cloud Console checklist", () => {
    const guide = formatSetupGuide(raw, "a@b.com");
    assert.match(guide, /OAuth consent screen/);
    assert.match(guide, /Test users/);
    assert.match(guide, /Desktop app/);
  });

  test("tells the operator to paste the client secret into the page, not run gog", () => {
    const guide = formatSetupGuide(raw, "user@example.com");
    assert.match(guide, /paste them into this page/i);
    assert.ok(!/gog auth add/.test(guide), "the guide must not tell the operator to run gog auth add anymore");
  });

  test("handles empty input without throwing", () => {
    assert.doesNotThrow(() => formatSetupGuide("", "a@b.com"));
    assert.match(formatSetupGuide("", "a@b.com"), /Cloud Console/);
  });
});
