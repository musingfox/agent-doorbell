import { defineWranglerConfig } from "wrangler/experimental-config";

// cf build hands bundling to Wrangler, which reads its build settings here, not in cloudflare.config.ts.
export default defineWranglerConfig({ minify: true });
