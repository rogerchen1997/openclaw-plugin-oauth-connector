// `openclaw plugins build` writes a new content-hashed control-ui bundle on
// every build but never removes the previous ones, so they pile up and inflate
// the published package. Keep only the bundle the manifest points at.
import { readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
const entry = manifest?.controlUi?.entry;
if (!entry) process.exit(0);

const keep = entry.split("/")[2];
const dir = join(root, "dist", "control-ui");
if (!existsSync(dir)) process.exit(0);

for (const name of readdirSync(dir)) {
  if (name === keep) continue;
  rmSync(join(dir, name), { recursive: true, force: true });
  console.log(`removed stale bundle ${name}`);
}
