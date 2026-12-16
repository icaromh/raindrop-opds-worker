import { env, SELF } from "cloudflare:test";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { verifyBasicAuth } from "../src/auth.ts";
import { buildArticleEpub, generateFallbackCoverSvg } from "../src/epub.ts";
import {
	buildContentDisposition,
	detectImageFormat,
	extractArticleHtml,
	IMAGE_ACCEPT_HEADER,
} from "../src/extractor.ts";
import { buildAcquisitionFeed, escapeXml } from "../src/opds.ts";

const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const FAKE_SVG = new TextEncoder().encode(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#000"/></svg>',
);
const FAKE_AVIF = new Uint8Array([
	0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
]);

/**
 * Inspects local ZIP file headers (PK\x03\x04) to return compression method per entry (0 = stored, 8 = deflate).
 */
function readZipCompressionMethods(zipBytes: Uint8Array): Map<string, number> {
	const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
	const decoder = new TextDecoder();
	const methods = new Map<string, number>();
	for (let offset = 0; offset + 30 <= zipBytes.byteLength; offset++) {
		if (
			zipBytes[offset] === 0x50 &&
			zipBytes[offset + 1] === 0x4b &&
			zipBytes[offset + 2] === 0x03 &&
			zipBytes[offset + 3] === 0x04
		) {
			const method = view.getUint16(offset + 8, true);
			const nameLen = view.getUint16(offset + 26, true);
			if (offset + 30 + nameLen <= zipBytes.byteLength) {
				const name = decoder.decode(zipBytes.subarray(offset + 30, offset + 30 + nameLen));
				methods.set(name, method);
			}
		}
	}
	return methods;
}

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
		const dirty = "React & Vite <19> \"Guide\" '2026'\x00\x08";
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
		expect(xml).toContain('href="https://opds.icaromh.com/article/4242.epub"');
		expect(xml).toContain('type="application/epub+zip"');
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
		await env.ARTICLE_CACHE.put(
			"article:v1:html:777:img=1",
			"<!DOCTYPE html><html><body>Cached!</body></html>",
			{
				metadata: { titleEncoded: encodeURIComponent("Cached Crochê Guide") },
			},
		);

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

	it("inlines images with Referer, non-AVIF Accept header, magic-byte fallback, and URL deduplication", async () => {
		const sampleHtml = `<!DOCTYPE html>
<html lang="en">
<head><title>Offline Image Article</title></head>
<body>
  <article>
    <h1>Offline Image Article</h1>
    <p>This article verifies that repeated image URLs are fetched only once, that Referer and non-AVIF Accept headers are sent, and that generic octet-stream responses are detected via magic bytes.</p>
    <p><img src="/img/diagram.bin" alt="Diagram 1" /></p>
    <p>More commentary about the architecture diagram so Readability preserves the entire body and both occurrences of the image.</p>
    <p><img src="/img/diagram.bin" alt="Diagram 1 repeated" /></p>
    <p><img src="/img/photo.avif" alt="Unsupported AVIF" /></p>
  </article>
</body>
</html>`;

		const fetchedImages: Array<{ url: string; accept: string | null; referer: string | null }> = [];
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "https://blog.example.org/posts/images") {
				return new Response(sampleHtml, {
					status: 200,
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}
			const headers = new Headers(init?.headers);
			fetchedImages.push({
				url,
				accept: headers.get("Accept"),
				referer: headers.get("Referer"),
			});
			if (url.endsWith("/img/diagram.bin")) {
				// Misconfigured bucket serving PNG bytes with application/octet-stream
				return new Response(FAKE_PNG, {
					status: 200,
					headers: { "Content-Type": "application/octet-stream" },
				});
			}
			if (url.endsWith("/img/photo.avif")) {
				return new Response(FAKE_AVIF, {
					status: 200,
					headers: { "Content-Type": "application/octet-stream" },
				});
			}
			return new Response("Not found", { status: 404 });
		};

		const result = await extractArticleHtml(
			{
				_id: 101,
				title: "Offline Image Article",
				link: "https://blog.example.org/posts/images",
				domain: "blog.example.org",
			},
			{ inlineImages: true, fetchImpl: mockFetch },
		);

		expect(result.cacheable).toBe(true);
		expect(result.transientImageFailures).toBe(0);
		// Duplicate /img/diagram.bin was fetched only once
		expect(fetchedImages.filter((f) => f.url.endsWith("/img/diagram.bin"))).toHaveLength(1);
		expect(fetchedImages[0].accept).toBe(IMAGE_ACCEPT_HEADER);
		expect(fetchedImages[0].accept).not.toContain("image/avif");
		expect(fetchedImages[0].referer).toBe("https://blog.example.org/posts/images");

		// Both <img> elements received the inlined PNG data URI
		const pngDataMatches = result.html.match(/data:image\/png;base64,/g) ?? [];
		expect(pngDataMatches).toHaveLength(2);
		// AVIF bytes were rejected via magic-byte check and logged
		expect(result.html).not.toContain("data:image/avif");
		expect(warnSpy).toHaveBeenCalled();
	});

	it("unwraps <picture>, <noscript>, and promotes lazy attributes and srcset over data: placeholders", async () => {
		const sampleHtml = `<!DOCTYPE html>
<html lang="en">
<head><title>Lazy Media Test</title></head>
<body>
  <article>
    <h1>Modern Responsive Images</h1>
    <p>Publishers commonly wrap images in picture tags, lazy-load attributes with 1x1 GIF placeholders, and noscript fallbacks.</p>
    <picture>
      <source type="image/avif" srcset="/pic.avif 800w" />
      <source type="image/jpeg" srcset="/pic-600.jpg 600w, /pic-1000.jpg 1000w, /pic-2400.jpg 2400w" />
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="From picture source" />
    </picture>
    <p>Another paragraph with a lazy GIF placeholder promoted from data-lazy and a Cloudinary-style srcset with commas in URLs.</p>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-lazy="/lazy-photo.jpg" alt="Lazy GIF placeholder" />
    <img src="data:image/png;base64,iVBORw0KGgo=" srcset="https://cdn.example.org/w_400,f_auto/hero.jpg 400w, https://cdn.example.org/w_900,f_auto/hero.jpg 900w" alt="Srcset commas" />
    <p>Standalone noscript fallback and deduplicated lazy+noscript pair:</p>
    <img class="lazy" src="data:image/webp;base64,UklGRh4=" /><noscript><img src="/from-noscript.png" alt="Noscript replacement" /></noscript>
    <figure><noscript><img src="/standalone-noscript.png" alt="Standalone noscript" /></noscript><figcaption>Caption</figcaption></figure>
    <noscript><img width="1" height="1" src="https://tracker.example.org/pixel.gif" /></noscript>
  </article>
</body>
</html>`;

		const mockFetch: typeof fetch = async () =>
			new Response(sampleHtml, {
				status: 200,
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});

		const result = await extractArticleHtml(
			{
				_id: 102,
				title: "Lazy Media Test",
				link: "https://site.example.org/story",
				domain: "site.example.org",
			},
			{ inlineImages: false, fetchImpl: mockFetch },
		);

		expect(result.bodyHtml).not.toContain("<picture");
		expect(result.bodyHtml).not.toContain("<source");
		expect(result.bodyHtml).not.toContain("srcset=");
		expect(result.bodyHtml).not.toContain("<noscript");
		expect(result.bodyHtml).not.toContain("tracker.example.org");
		expect(result.bodyHtml).toContain('src="https://site.example.org/pic-1000.jpg"');
		expect(result.bodyHtml).toContain('src="https://site.example.org/lazy-photo.jpg"');
		expect(result.bodyHtml).toContain('src="https://cdn.example.org/w_900,f_auto/hero.jpg"');
		expect(result.bodyHtml).toContain('src="https://site.example.org/from-noscript.png"');
		expect(result.bodyHtml).toContain('src="https://site.example.org/standalone-noscript.png"');
		// Ensure the noscript fallback replaced the placeholder rather than duplicating it
		expect(result.bodyHtml.match(/from-noscript\.png/g)).toHaveLength(1);
	});

	it("marks cacheable=false on transient image errors (5xx/network) but stays cacheable on 404", async () => {
		const makeHtml = (imgPath: string) => `<!DOCTYPE html>
<html><head><title>Transient Test</title></head><body><article>
  <h1>Transient Image Handling</h1>
  <p>Long enough body paragraph so Readability extracts the full article content reliably without triggering fallback mode.</p>
  <p><img src="${imgPath}" alt="Test" /></p>
</article></body></html>`;

		vi.spyOn(console, "warn").mockImplementation(() => {});

		const transientFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/post")) {
				return new Response(makeHtml("/flaky.png"), {
					status: 200,
					headers: { "Content-Type": "text/html" },
				});
			}
			return new Response("Service Unavailable", { status: 503 });
		};

		const transientRes = await extractArticleHtml(
			{ _id: 103, title: "Transient", link: "https://example.org/post", domain: "example.org" },
			{ inlineImages: true, fetchImpl: transientFetch },
		);
		expect(transientRes.transientImageFailures).toBe(1);
		expect(transientRes.cacheable).toBe(false);

		const notFoundFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/post")) {
				return new Response(makeHtml("/gone.png"), {
					status: 200,
					headers: { "Content-Type": "text/html" },
				});
			}
			return new Response("Not Found", { status: 404 });
		};

		const notFoundRes = await extractArticleHtml(
			{ _id: 104, title: "NotFound", link: "https://example.org/post", domain: "example.org" },
			{ inlineImages: true, fetchImpl: notFoundFetch },
		);
		expect(notFoundRes.transientImageFailures).toBe(0);
		expect(notFoundRes.cacheable).toBe(true);
	});

	it("detectImageFormat sniffs magic bytes and rejects AVIF and HTML error pages", () => {
		expect(detectImageFormat(FAKE_PNG, "application/octet-stream")).toEqual({
			ext: "png",
			mediaType: "image/png",
		});
		expect(detectImageFormat(FAKE_JPEG, null)).toEqual({
			ext: "jpg",
			mediaType: "image/jpeg",
		});
		expect(detectImageFormat(FAKE_SVG, "text/plain")).toEqual({
			ext: "svg",
			mediaType: "image/svg+xml",
		});
		expect(detectImageFormat(FAKE_AVIF, "image/avif")).toBeNull();
		expect(detectImageFormat(FAKE_AVIF, "image/jpeg")).toBeNull();
		expect(
			detectImageFormat(new TextEncoder().encode("<!DOCTYPE html><html></html>"), "image/jpeg"),
		).toBeNull();
	});
});

describe("EPUB generation & cover embedding", () => {
	it("generates an EPUB with an SVG fallback cover when no cover URL is present", async () => {
		const extracted = {
			html: "<html></html>",
			bodyHtml: "<p>Hello <b>EPUB</b><br>World</p>",
			title: "Offline Reading on E-Ink",
			byline: "Jane Doe",
			domain: "example.com",
			savedDate: "2026-12-15T00:00:00Z",
			sourceUrl: "https://example.com/post",
			lang: "en",
			tags: ["koreader", "eink"],
			cacheable: true,
		};

		const epubBytes = await buildArticleEpub(
			{
				_id: 555,
				title: "Offline Reading on E-Ink",
				link: "https://example.com/post",
				excerpt: "A practical guide to offline reading.",
				note: "Read on weekend",
			},
			extracted,
		);

		const files = unzipSync(epubBytes);
		expect(new TextDecoder().decode(files["mimetype"])).toBe("application/epub+zip");
		const opf = new TextDecoder().decode(files["OEBPS/content.opf"]);
		expect(opf).toContain('<meta name="cover" content="cover-image" />');
		expect(opf).toContain('href="cover.svg"');
		expect(opf).toContain(
			"<dc:description>Note: Read on weekend\n\nA practical guide to offline reading.</dc:description>",
		);
		const svg = new TextDecoder().decode(files["OEBPS/cover.svg"]);
		expect(svg).toContain("EXAMPLE.COM");
		expect(svg).toContain("Offline Reading on");
		expect(svg).toContain("E-Ink");
		const articleXhtml = new TextDecoder().decode(files["OEBPS/article.xhtml"]);
		expect(articleXhtml).toContain("<br />");
	});

	it("embeds fetched JPEG cover image when Raindrop provides item.cover", async () => {
		const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
		const mockFetch: typeof fetch = async () =>
			new Response(fakeJpeg, {
				status: 200,
				headers: { "Content-Type": "image/jpeg" },
			});

		const epubBytes = await buildArticleEpub(
			{
				_id: 556,
				title: "Article With Hero Cover",
				link: "https://example.com/post",
				cover: "https://cdn.example.com/hero.jpg",
			},
			{
				html: "<html></html>",
				bodyHtml: "<p>Body text</p>",
				title: "Article With Hero Cover",
				sourceUrl: "https://example.com/post",
				cacheable: true,
			},
			mockFetch,
		);

		const files = unzipSync(epubBytes);
		expect(files["OEBPS/cover.jpg"]).toEqual(fakeJpeg);
		const opf = new TextDecoder().decode(files["OEBPS/content.opf"]);
		expect(opf).toContain('href="cover.jpg" media-type="image/jpeg"');
	});

	it("serves cached EPUB from KV with application/epub+zip", async () => {
		const fakeEpub = generateFallbackCoverSvg({ title: "Dummy" });
		await env.ARTICLE_CACHE.put("article:v1:epub:888:img=1", fakeEpub.slice().buffer, {
			metadata: { titleEncoded: encodeURIComponent("EPUB Cover Test") },
		});

		const res = await SELF.fetch("https://opds.icaromh.com/article/888.epub", {
			headers: {
				Authorization: basicAuthHeader(env.OPDS_AUTH_USER, env.OPDS_AUTH_PASS),
			},
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("X-Cache")).toBe("HIT");
		expect(res.headers.get("Content-Type")).toBe("application/epub+zip");
		expect(res.headers.get("Content-Disposition")).toContain("EPUB Cover Test.epub");
	});

	it("packages body images into OEBPS/images/ manifest resources (raster uncompressed) and avoids data: URIs", async () => {
		const sampleHtml = `<!DOCTYPE html>
<html lang="en">
<head><title>EPUB Offline Images</title></head>
<body>
  <article>
    <h1>EPUB Offline Images</h1>
    <p>This article contains raster and vector images that must be stored as real EPUB 3 manifest files under OEBPS/images/ so KOReader renders them 100% offline.</p>
    <p><img src="/img/chart.png" alt="Chart" /></p>
    <p>Reusing the exact same chart URL should deduplicate to a single EPUB manifest image resource.</p>
    <p><img src="/img/chart.png" alt="Chart again" /></p>
    <p><img src="/img/icon.svg" alt="Vector Icon" /></p>
  </article>
</body>
</html>`;

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === "https://example.org/article") {
				return new Response(sampleHtml, {
					status: 200,
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}
			if (url.endsWith("/img/chart.png")) {
				return new Response(FAKE_PNG, {
					status: 200,
					headers: { "Content-Type": "application/octet-stream" },
				});
			}
			if (url.endsWith("/img/icon.svg")) {
				return new Response(FAKE_SVG, {
					status: 200,
					headers: { "Content-Type": "image/svg+xml" },
				});
			}
			return new Response("Not found", { status: 404 });
		};

		const item = {
			_id: 557,
			title: "EPUB Offline Images",
			link: "https://example.org/article",
			domain: "example.org",
		};
		const extracted = await extractArticleHtml(item, {
			inlineImages: true,
			imageMode: "assets",
			fetchImpl: mockFetch,
		});
		const epubBytes = await buildArticleEpub(item, extracted, mockFetch);

		const files = unzipSync(epubBytes);
		expect(files["OEBPS/images/img-1.png"]).toEqual(FAKE_PNG);
		expect(files["OEBPS/images/img-2.svg"]).toEqual(FAKE_SVG);
		expect(files["OEBPS/images/img-3.png"]).toBeUndefined();

		const opf = new TextDecoder().decode(files["OEBPS/content.opf"]);
		expect(opf).toContain('<item id="img-1" href="images/img-1.png" media-type="image/png" />');
		expect(opf).toContain('<item id="img-2" href="images/img-2.svg" media-type="image/svg+xml" />');

		const articleXhtml = new TextDecoder().decode(files["OEBPS/article.xhtml"]);
		expect(articleXhtml).toContain('src="images/img-1.png"');
		expect(articleXhtml).toContain('src="images/img-2.svg"');
		expect(articleXhtml).not.toContain("data:image/");

		const methods = readZipCompressionMethods(epubBytes);
		expect(methods.get("OEBPS/images/img-1.png")).toBe(0); // Raster image stored uncompressed
		expect(methods.get("OEBPS/images/img-2.svg")).toBe(8); // SVG compressed with deflate
	});

	it("promotes pre-existing base64 data URI images into OEBPS/images/ and preserves inline SVG XHTML case", async () => {
		const b64Png = btoa(String.fromCharCode(...FAKE_PNG));
		const epubBytes = await buildArticleEpub(
			{
				_id: 558,
				title: "Inline SVG and Data URI",
				link: "https://example.org/svg",
			},
			{
				html: "<html></html>",
				bodyHtml: `<p><img src="data:image/png;base64,${b64Png}" alt="Embedded" /></p><svg viewBox="0 0 100 50" preserveAspectRatio="xMidYMid meet"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0%" /></linearGradient><clipPath id="c"><rect width="10" height="10" /></clipPath></defs><foreignObject width="50" height="20"><p class="note">HTML inside SVG</p></foreignObject></svg>`,
				title: "Inline SVG and Data URI",
				sourceUrl: "https://example.org/svg",
				cacheable: true,
			},
		);

		const files = unzipSync(epubBytes);
		expect(files["OEBPS/images/img-1.png"]).toEqual(FAKE_PNG);

		const opf = new TextDecoder().decode(files["OEBPS/content.opf"]);
		expect(opf).toContain('<item id="img-1" href="images/img-1.png" media-type="image/png" />');

		const articleXhtml = new TextDecoder().decode(files["OEBPS/article.xhtml"]);
		expect(articleXhtml).toContain('src="images/img-1.png"');
		expect(articleXhtml).not.toContain("data:image/png;base64");
		expect(articleXhtml).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(articleXhtml).toContain('viewBox="0 0 100 50"');
		expect(articleXhtml).toContain('preserveAspectRatio="xMidYMid meet"');
		expect(articleXhtml).toContain('<linearGradient id="g" gradientUnits="userSpaceOnUse">');
		expect(articleXhtml).toContain('<clipPath id="c">');
		expect(articleXhtml).toContain(
			'<foreignObject width="50" height="20"><p class="note">HTML inside SVG</p></foreignObject>',
		);
	});
});
