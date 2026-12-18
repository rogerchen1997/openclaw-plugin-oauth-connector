// Node ESM loader hook that turns CSS imports into empty modules.
//
// The compiled `dist/control-ui.js` does `import "./control-ui.css"`, which
// Node cannot load (it has no CSS module type). The bundler inlines the
// stylesheet for the real bundle, but the plain tsc output keeps the import —
// so the DOM tests need this hook to load the module unchanged.
//
// Usage: node --import ./test/loader-css.mjs --test test/*.test.ts
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(pathToFileURL(new URL("./css-stub-hook.mjs", import.meta.url).pathname));
