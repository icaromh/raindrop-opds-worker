import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { verifyBasicAuth } from "../src/auth.ts";
import { buildContentDisposition, extractArticleHtml } from "../src/extractor.ts";
import { buildAcquisitionFeed, escapeXml } from "../src/opds.ts";

function basicAuthHeader(user: string, pass: string): string {
	return `Basic ${btoa(`${user}:${pass}`)}`;
}

describe("HTTP Basic Auth", () => {
	it("rejects unauthenticated OPDS requests with 401 and WWW-Authenticate", async () => {
		const res = await SELF.fetch("https://opds.icaromh.com/opds");
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate")).toContain("Basic");
	});

	it("rejects wrong credentials and accepts matching credentials", async () => {
		const badReq = new Request("https://opds.icaromh.com/opds", {
			headers: { Authorization: basicAuthHeader("wrong", "creds") },
		});
		const badRes = await verifyBasicAuth(badReq, "icaro", "secret-pass");
		expect(badRes?.status).toBe(401);

		const goodReq = new Request("https://opds.icaromh.com/opds", {
			headers: { Authorization: basicAuthHeader("icaro", "secret-pass") },
		});
		const goodRes = await verifyBasicAuth(goodReq, "icaro", "secret-pass");
		expect(goodRes).toBeNull();
	});

	it("allows unauthenticated /health endpoint", async () => {
		const res = await SELF.fetch("https://opds.icaromh.com/health");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "ok", service: "raindrop-opds" });
	});
});

describe("OPDS XML feed generation", () => {
	it("escapes XML entities and strips illegal control characters", () => {
		const dirty = 'React & Vite <19> "Guide" \'2026\'\x00\x08';
		expect(escapeXml(dirty)).toBe("React &amp; Vite &lt;19&gt; &quot;Guide&quot; &apos;2026&apos;");
	});

	it("builds valid KOReader-compatible acquisition entries ending in .html", () => {
		const xml = buildAcquisitionFeed({
			id: "urn:raindrop:collection:0",
			title: "All Bookmarks",
			selfHref: "https://opds.icaromh.com/opds/collection/0",
			origin: "https://opds.icaromh.com",
			nextHref: "https://opds.icaromh.com/opds/collection/0?page=1",
			items: [
				{
					_id: 4242,
					title: "Migrating & Scaling Crochê Patterns",
					domain: "example.com",
					link: "https://example.com/post?a=1&b=2",
					excerpt: "A deep dive into frontend & crafts.",
					tags: ["frontend", "croche"],
					created: "2026-11-30T10:00:00.000Z",
				},
			],
		});

		expect(xml).toContain('rel="http://opds-spec.org/acquisition"');
		expect(xml).toContain('href="https://opds.icaromh.com/article/4242.html"');
		expect(xml).toContain('type="text/html"');
		expect(xml).toContain("Migrating &amp; Scaling Crochê Patterns");
		expect(xml).toContain('href="https://example.com/post?a=1&amp;b=2"');
		expect(xml).toContain('rel="next"');
	});
});

describe("Readability HTML extraction & KV cache", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("extracts clean readable HTML, resolves relative links, and strips scripts", async () => {
		const sampleHtml = `<!DOCTYPE html>
<html lang="en">
<head><title>Test Engineering Post</title></head>
<body>
  <nav><a href="/login">Sign in</a></nav>
  <script>window.tracking = true;</script>
  <article>
    <h1>Why Static HTML Shines on E-Ink</h1>
    <p>By Jane Doe</p>
    <p>KOReader renders standalone HTML files natively through CreEngine with full typography controls, reflow, dictionary lookup, and highlights across long technical articles.</p>
    <p>Second paragraph with a <a href="/docs/guide">relative link</a> and lazy image <img data-src="/img/diagram.png" alt="Architecture" /> so offline readers get complete URLs.</p>
  </article>
  <footer>Copyright 2026</footer>
</body>
</html>`;

		const mockFetch: typeof fetch = async () =>
			new Response(sampleHtml, {
				status: 200,
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});

		const result = await extractArticleHtml(
			{
				_id: 99,
				title: "Fallback Title",
				link: "https://blog.example.org/posts/eink-html",
				domain: "blog.example.org",
				tags: ["koreader"],
			},
			{ inlineImages: false, fetchImpl: mockFetch },
		);

		expect(result.cacheable).toBe(true);
		expect(result.html).toContain("<!DOCTYPE html>");
		expect(result.html).toContain("KOReader renders standalone HTML files natively");
		expect(result.html).toContain('href="https://blog.example.org/docs/guide"');
		expect(result.html).toContain('src="https://blog.example.org/img/diagram.png"');
		expect(result.html).not.toContain("window.tracking");
	});

	it("stores and reads cached articles from KV binding", async () => {
		await env.ARTICLE_CACHE.put("article:v1:777:img=1", "<!DOCTYPE html><html><body>Cached!</body></html>", {
			metadata: { titleEncoded: encodeURIComponent("Cached Crochê Guide") },
		});

		const res = await SELF.fetch("https://opds.icaromh.com/article/777.html", {
			headers: {
				Authorization: basicAuthHeader(env.OPDS_AUTH_USER, env.OPDS_AUTH_PASS),
			},
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("X-Cache")).toBe("HIT");
		expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
		expect(res.headers.get("Content-Disposition")).toContain("Cached Croche Guide.html");
		expect(await res.text()).toContain("Cached!");
	});

	it("formats UTF-8 and ASCII Content-Disposition filenames safely", () => {
		const header = buildContentDisposition("Padrão de Crochê: Guia #1", 123);
		expect(header).toContain('filename="Padrao de Croche Guia 1.html"');
		expect(header).toContain("filename*=UTF-8''");
	});
});
