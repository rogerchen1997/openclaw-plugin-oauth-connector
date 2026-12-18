import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

const SECRET_PATTERNS: Array<{ rule: RegExp; label: string }> = [
  { rule: /\/home\/[a-z0-9_-]+\//i, label: "machine-specific home path" },
  { rule: /GOCSPX-/, label: "Google OAuth client secret" },
  { rule: /\bclh_[A-Za-z0-9]{10,}/, label: "ClawHub token" },
  { rule: /\bghp_[A-Za-z0-9]{20,}/, label: "GitHub token" },
  { rule: /\bsk-[A-Za-z0-9]{20,}/, label: "provider API key" },
  // A personal mailbox. The `your@gmail.com` input placeholder is excluded
  // by matching the whole address and rejecting the placeholder explicitly.
  {
    rule: /\b(?!(?:your|test|example|user)@)[A-Za-z0-9._%+-]+@gmail\.com\b/i,
    label: "personal mailbox",
  },
  { rule: /192\.168\.\d+\.\d+/, label: "LAN address" },
  // Dev-only checkout / maintenance references must not reach user-facing
  // docs (the README and NOTICE ship in the published package).
  { rule: /workspace-coding-agent/, label: "dev checkout path" },
  { rule: /sync-runtime\.sh/, label: "local dev script" },
];

function sourceFiles(): string[] {
  const files: string[] = [];
  // The test files themselves contain the patterns they look for.
  for (const dir of ["src", "dist", "assets"]) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|js|json|css|md|svg)$/.test(entry.name)) files.push(full);
      }
    };
    walk(base);
  }
  // Root-level published documents (README.md, NOTICE).
  for (const name of ["README.md", "NOTICE"]) {
    const full = join(root, name);
    if (existsSync(full)) files.push(full);
  }
  return files;
}

describe("no secrets or machine-specific paths in published files", () => {
  test("source, build output and docs contain no secrets or home paths", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(file, "utf8");
      for (const { rule, label } of SECRET_PATTERNS) {
        if (rule.test(text)) offenders.push(`${file.replace(root, "")} :: ${label}`);
      }
    }
    assert.deepEqual(offenders, [], `found leaks:\n${offenders.join("\n")}`);
  });

  test("the gog executable is resolved from PATH, not a hardcoded path", () => {
    const text = readFileSync(join(root, "src/index.ts"), "utf8");
    assert.ok(!text.includes("/home/"), "src/index.ts must not contain a home path");
    assert.match(text, /which/, "src/index.ts should resolve gog via PATH lookup");
  });
});

describe("package metadata", () => {
  test("package name matches the plugin id (ClawHub requires it)", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.equal(pkg.name, manifest.id);
  });

  test("package and manifest versions agree", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.equal(pkg.version, manifest.version);
  });

  test("the manifest declares the runtime entry and control UI bundle", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.ok(manifest.activation?.onStartup, "manifest should activate on startup");
    assert.ok(manifest.controlUi?.entry, "manifest should declare a controlUi entry");
    assert.ok(existsSync(join(root, manifest.controlUi.entry)), "controlUi entry file must exist");
  });

  test("the manifest declares a reload turn handover (no per-turn state)", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.ok(manifest.reload?.turnHandover, "manifest should declare reload.turnHandover");
  });

  test("defineFeaturePlugin cannot express reload, so the field must survive a rebuild", async () => {
    // `defineFeaturePlugin` has no `reload` option, so `plugins build` only
    // preserves this field if it is already in the manifest. Rebuild and assert.
    const manifestPath = join(root, "openclaw.plugin.json");
    const before = readFileSync(manifestPath, "utf8");
    try {
      await execFileAsync("openclaw", ["plugins", "build", "--entry", "./dist/index.js"], { cwd: root });
      const after = JSON.parse(readFileSync(manifestPath, "utf8"));
      assert.equal(after.reload?.turnHandover, true, "plugins build must not drop reload.turnHandover");
    } finally {
      // restore whatever the build produced; the field must be present either way
      const restored = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!restored.reload?.turnHandover) {
        const original = JSON.parse(before);
        original.reload = { turnHandover: true };
        json.dump(original, open(manifestPath, "w", encoding="utf-8"), ensure_ascii=False, indent=2);
        open(manifestPath, "a", encoding="utf-8").write("\n");
      }
    }
  });

  test("the plugin exposes no agent tools (UI-only on purpose)", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    const tools = manifest.contracts?.tools ?? [];
    assert.equal(tools.length, 0, "the plugin is intentionally UI-only");
  });


  test("only one control-ui bundle is shipped (stale ones are cleaned)", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    const entry = manifest.controlUi?.entry ?? "";
    const keep = entry.split("/")[2];
    const dir = join(root, "dist", "control-ui");
    const bundles = existsSync(dir) ? readdirSync(dir) : [];
    assert.deepEqual(bundles, [keep], "stale control-ui bundles inflate the package");
  });

  test("the build script cleans stale control-ui bundles", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.match(pkg.scripts?.build ?? "", /clean-stale-bundles/);
  });

  test("npm test is wired up", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    // The CSS loader hook is required: dist/control-ui.js imports the
    // stylesheet, which Node cannot load without it.
    assert.match(pkg.scripts?.test ?? "", /--test/);
    assert.match(pkg.scripts?.test ?? "", /loader-css/);
  });
});

describe("built output is current", () => {
  test("the built entry exports a default plugin definition", async () => {
    const { stdout } = await execFileAsync(
      "node",
      ["-e", "import('./dist/index.js').then((m) => process.stdout.write(typeof m.default))"],
      { cwd: root },
    );
    assert.equal(stdout.trim(), "object");
  });
});

describe("the plugin icon", () => {
  /** Mirrors the host's own SVG validation (normalizeSessionIconValue). */
  const MAX_ICON_BYTES = 16384;

  function isSelfContainedSvg(text: string): boolean {
    return (
      !text.includes("\0") &&
      !/<!doctype|<!entity/iu.test(text) &&
      !/<\s*(?:script|foreignObject|image|use|iframe)\b/iu.test(text) &&
      !/\b(?:href|xlink:href|src)\s*=/iu.test(text) &&
      /^\s*<svg\b/iu.test(text) &&
      /<\/svg>\s*$/iu.test(text)
    );
  }

  test("the manifest declares the icon for both navigation and panels", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.controlUi?.navigationIcon, "assets/icon.svg");
    assert.equal(manifest.controlUi?.panelIcon, "assets/icon.svg");
  });

  test("the declared icon file exists and is a self-contained SVG", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    const iconPath = join(root, manifest.controlUi.navigationIcon);
    assert.ok(existsSync(iconPath), "the declared navigationIcon must exist");

    const svg = readFileSync(iconPath, "utf8").trim();
    assert.ok(svg.startsWith("<"), "the icon must be inline SVG markup");
    assert.ok(
      isSelfContainedSvg(svg),
      "the icon must be self-contained: no <script>/<image>/<use> and no href/src attributes",
    );
    assert.ok(
      Buffer.byteLength(svg) <= MAX_ICON_BYTES,
      `the icon must be at most ${MAX_ICON_BYTES} bytes`,
    );
  });

  /**
   * The registry listing renders `assets/icon.png` (the host's portable icon
   * path), NOT the manifest SVG. Without this PNG the ClawHub listing shows a
   * generic plug glyph.
   */
  test("the portable PNG icon exists and is a real PNG with alpha", () => {
    const pngPath = join(root, "assets", "icon.png");
    assert.ok(existsSync(pngPath), "assets/icon.png must exist for the registry listing");

    const png = readFileSync(pngPath);
    assert.deepEqual(
      [...png.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "assets/icon.png must start with the PNG signature",
    );
    // IHDR width/height are big-endian uint32 at offsets 16 and 20.
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.ok(width >= 256 && height >= 256, `the icon must be at least 256x256, got ${width}x${height}`);
    // Colour type 6 = RGBA. Transparency matters: the listing renders on dark.
    assert.equal(png[25], 6, "assets/icon.png must be RGBA so it works on dark backgrounds");
  });

  test("the manifest declares an accurate category", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    const categories = manifest.categories ?? [];
    // The registry requires EXACTLY ONE category from its taxonomy and
    // rejects a release that declares more.
    assert.equal(categories.length, 1, "the registry requires exactly one category");
    assert.ok(
      categories.includes("integrations"),
      "the category should be 'integrations' for a Google Workspace connector",
    );
    // The registry renders the category as the listing hashtag.
    assert.ok(
      !categories.includes("security"),
      "'security' was the wrong category for an OAuth/connectivity plugin",
    );
  });

  test("the icon is published in the package", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.ok(
      (pkg.files ?? []).includes("assets"),
      "package.json files must include assets so the icon ships",
    );
  });

  test("the Gmail trademark is attributed", () => {
    const notice = readFileSync(join(root, "NOTICE"), "utf8");
    assert.match(notice, /trademark of Google LLC/);
    assert.match(notice, /no endorsement/i);
  });
});

describe("the plugin UI is English-only", () => {
  /** CJK ideographs and CJK punctuation that would indicate untranslated text. */
  const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

  test("no CJK characters remain in the source or build output", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (CJK.test(line)) {
          offenders.push(`${file.replace(root, "")}:${index + 1} :: ${line.trim().slice(0, 80)}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `untranslated text found:\n${offenders.join("\n")}`);
  });

  test("the manifest advertises the plugin in English", () => {
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.name, "Gmail Connection");
    assert.ok(!CJK.test(manifest.name));
    assert.ok(!CJK.test(manifest.description));
  });

  test("the README is written in English", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const offenders = readme
      .split(/\r?\n/)
      .filter((line) => CJK.test(line))
      .slice(0, 5);
    assert.deepEqual(offenders, [], `untranslated README lines:\n${offenders.join("\n")}`);
  });
});
