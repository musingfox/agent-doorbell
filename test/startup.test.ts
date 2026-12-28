import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";

const OAUTH_PACKAGE = "@cloudflare/workers-oauth-provider";

/** Every module that loading `entry` runs, following static imports only. Type-only imports are dropped. */
function staticallyLoaded(entry: string): Map<string, string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Map<string, string>([[entry, entry]]);
  const pending = [entry];
  for (let file; (file = pending.pop()); ) {
    for (const { path, kind } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (kind !== "import-statement" || path.startsWith("cloudflare:") || path.startsWith("node:")) continue;
      const resolved = Bun.resolveSync(path, dirname(file));
      if (seen.has(resolved)) continue;
      seen.set(resolved, path);
      pending.push(resolved);
    }
  }
  return seen;
}

// The cron run and /rings must not pay for the OAuth library's top-level code; serveOAuth loads it when it needs it.
test("starting the Worker does not load the OAuth library", () => {
  const specifiers = [...staticallyLoaded(require.resolve("../src/index.ts")).values()];
  expect(specifiers.filter((s) => s.startsWith(OAUTH_PACKAGE))).toEqual([]);
});
