import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	accountId: "199174bcdb2c2225ba700282b6897305",
	worker: {
		name: "raindrop-opds",
		compatibilityDate: "2026-11-30",
		compatibilityFlags: ["nodejs_compat"],
		domains: ["opds.icaromh.com"],
		observability: {
			enabled: true,
			logs: { enabled: true, headSamplingRate: 1 },
			traces: { enabled: true, headSamplingRate: 0.1 },
		},
		entrypoint,
		env: {
			RAINDROP_TOKEN: bindings.secret(),
			OPDS_AUTH_USER: bindings.secret(),
			OPDS_AUTH_PASS: bindings.secret(),
			AUTO_TAG_ON_DOWNLOAD: bindings.text(""),
			INLINE_IMAGES: bindings.text("true"),
			CACHE_TTL_SECONDS: bindings.text("2592000"),
			ARTICLE_CACHE: bindings.kv({ id: "925ec3a1aa594c9eb6ac51d20ee68eb8" }),
		},
	},
});
