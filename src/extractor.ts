import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { RaindropItem } from "./raindrop.ts";

const MAX_HTML_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling for Worker memory
const MAX_INLINE_IMAGES = 8;
const MAX_SINGLE_IMAGE_BYTES = 400 * 1024; // 400 KB per image
const MAX_TOTAL_IMAGE_BYTES = 2.5 * 1024 * 1024; // 2.5 MB total inline budget

const BROWSER_HEADERS: Record<string, string> = {
	"User-Agent":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7",
};

export interface ExtractedArticleResult {
	html: string;
	bodyHtml: string;
	title: string;
	byline?: string | null;
	excerpt?: string | null;
	domain?: string;
	savedDate?: string;
	sourceUrl: string;
	lang?: string | null;
	tags?: string[];
	cacheable: boolean;
}

export interface ExtractOptions {
	inlineImages: boolean;
	fetchImpl?: typeof fetch;
}

export function escapeHtml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
	if (!response.body) {
		return new Uint8Array(0);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel("Response exceeded maximum allowed byte size");
					throw new Error(`Response exceeded ${maxBytes} bytes limit`);
				}
				chunks.push(value);
			}
		}
	} finally {
		reader.releaseLock();
	}

	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

function detectCharset(contentType: string | null, bytes: Uint8Array): string {
	const headerMatch = contentType?.match(/charset=([^\s;]+)/i);
	if (headerMatch?.[1]) {
		return headerMatch[1].replace(/^["']|["']$/g, "").trim();
	}
	// Sniff first 1024 bytes for <meta charset="...">
	const headAscii = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
	const metaMatch =
		headAscii.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9._-]+)\s*["']?/i) ??
		headAscii.match(/content=["'][^"']*charset=([a-zA-Z0-9._-]+)/i);
	return metaMatch?.[1] ?? "utf-8";
}

function decodeHtmlBytes(bytes: Uint8Array, contentType: string | null): string {
	const charset = detectCharset(contentType, bytes);
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

type LinkedomDocument = ReturnType<typeof parseHTML>["document"];
type LinkedomElement = NonNullable<ReturnType<LinkedomDocument["getElementById"]>>;

function resolveRelativeUrls(doc: LinkedomDocument, baseUrl: string): void {
	// Promote lazy-loaded image sources before Readability inspects them
	for (const node of doc.querySelectorAll("img")) {
		const img = node as LinkedomElement;
		const lazySrc =
			img.getAttribute("data-src") ??
			img.getAttribute("data-original") ??
			img.getAttribute("data-lazy-src");
		const currentSrc = img.getAttribute("src") ?? "";
		if (lazySrc && (!currentSrc || currentSrc.startsWith("data:image/svg"))) {
			img.setAttribute("src", lazySrc);
		}
		const src = img.getAttribute("src");
		if (src && !src.startsWith("data:")) {
			try {
				img.setAttribute("src", new URL(src, baseUrl).href);
			} catch {
				// Ignore invalid relative URLs
			}
		}
		img.removeAttribute("srcset");
		img.removeAttribute("loading");
	}

	for (const node of doc.querySelectorAll("a[href]")) {
		const anchor = node as LinkedomElement;
		const href = anchor.getAttribute("href");
		if (href && !href.startsWith("#") && !href.startsWith("mailto:") && !href.startsWith("javascript:")) {
			try {
				anchor.setAttribute("href", new URL(href, baseUrl).href);
			} catch {
				// Ignore invalid URLs
			}
		}
	}

	for (const node of doc.querySelectorAll("script, style, noscript, iframe, form, button, dialog")) {
		(node as LinkedomElement).remove();
	}
}

async function inlineArticleImages(
	contentHtml: string,
	fetchImpl: typeof fetch,
): Promise<string> {
	const { document } = parseHTML(`<div id="root">${contentHtml}</div>`);
	const root = document.getElementById("root");
	if (!root) return contentHtml;

	const images = (Array.from(root.querySelectorAll("img")) as LinkedomElement[]).filter((img) => {
		const src = img.getAttribute("src") ?? "";
		return src.startsWith("https://") || src.startsWith("http://");
	});

	const candidates = images.slice(0, MAX_INLINE_IMAGES);
	let totalBytesUsed = 0;

	await Promise.all(
		candidates.map(async (img) => {
			const src = img.getAttribute("src");
			if (!src) return;
			try {
				const res = await fetchImpl(src, {
					headers: {
						"User-Agent": BROWSER_HEADERS["User-Agent"],
						Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
					},
					signal: AbortSignal.timeout(4_000),
				});
				if (!res.ok) return;
				const ct = (res.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
				if (!ct.startsWith("image/")) return;

				const contentLen = Number(res.headers.get("Content-Length") ?? "0");
				if (contentLen > MAX_SINGLE_IMAGE_BYTES) return;

				const bytes = await readBoundedBytes(res, MAX_SINGLE_IMAGE_BYTES);
				if (bytes.byteLength === 0) return;
				if (totalBytesUsed + bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) return;
				totalBytesUsed += bytes.byteLength;

				img.setAttribute("src", `data:${ct};base64,${toBase64(bytes)}`);
			} catch {
				// Leave original external URL intact on timeout or size cap
			}
		}),
	);

	return root.innerHTML;
}

function wrapCleanHtmlDocument(params: {
	title: string;
	byline?: string | null;
	domain?: string;
	savedDate?: string;
	sourceUrl: string;
	lang?: string | null;
	tags?: string[];
	bodyHtml: string;
}): string {
	const langAttr = params.lang ? ` lang="${escapeHtml(params.lang)}"` : "";
	const metaPieces: string[] = [];
	if (params.byline?.trim()) metaPieces.push(escapeHtml(params.byline.trim()));
	if (params.domain?.trim()) metaPieces.push(escapeHtml(params.domain.trim()));
	if (params.savedDate) metaPieces.push(escapeHtml(params.savedDate.slice(0, 10)));

	const tagsHtml =
		params.tags && params.tags.length > 0
			? `<p class="article-tags">${params.tags.map((t) => `#${escapeHtml(t)}`).join(" ")}</p>`
			: "";

	return `<!DOCTYPE html>
<html${langAttr}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(params.title)}</title>
  ${params.byline?.trim() ? `<meta name="author" content="${escapeHtml(params.byline.trim())}" />` : ""}
  <style>
    body {
      line-height: 1.55;
      margin: 0 auto;
      padding: 0.5em;
    }
    header.article-header {
      margin-bottom: 1.25em;
      padding-bottom: 0.75em;
      border-bottom: 1px solid #888;
    }
    header.article-header h1 {
      margin: 0 0 0.35em 0;
      line-height: 1.25;
    }
    p.article-meta, p.article-source, p.article-tags {
      font-size: 0.88em;
      margin: 0.25em 0;
    }
    img, figure {
      max-width: 100%;
      height: auto;
    }
    pre, code {
      font-family: monospace;
      font-size: 0.9em;
    }
    pre {
      white-space: pre-wrap;
      word-wrap: break-word;
      padding: 0.6em;
      border: 1px solid #999;
    }
    blockquote {
      margin: 0.8em 0;
      padding-left: 0.9em;
      border-left: 3px solid #888;
    }
    table {
      border-collapse: collapse;
      width: 100%;
      margin: 0.8em 0;
    }
    th, td {
      border: 1px solid #888;
      padding: 0.35em 0.5em;
      text-align: left;
    }
  </style>
</head>
<body>
  <header class="article-header">
    <h1>${escapeHtml(params.title)}</h1>
    ${metaPieces.length > 0 ? `<p class="article-meta">${metaPieces.join(" • ")}</p>` : ""}
    ${tagsHtml}
    <p class="article-source"><a href="${escapeHtml(params.sourceUrl)}">${escapeHtml(params.sourceUrl)}</a></p>
  </header>
  <main>
${params.bodyHtml}
  </main>
</body>
</html>
`;
}

function buildFallbackBody(item: RaindropItem, reason: string): string {
	const blocks: string[] = [];
	if (item.note?.trim()) {
		blocks.push(`<blockquote><strong>Personal Note:</strong> ${escapeHtml(item.note.trim())}</blockquote>`);
	}
	if (item.excerpt?.trim()) {
		blocks.push(`<p>${escapeHtml(item.excerpt.trim())}</p>`);
	}
	blocks.push(
		`<p><em>Full article content could not be extracted automatically (${escapeHtml(reason)}).</em></p>`,
	);
	return blocks.join("\n");
}

export async function extractArticleHtml(
	item: RaindropItem,
	options: ExtractOptions,
): Promise<ExtractedArticleResult> {
	const fetchImpl: typeof fetch = options.fetchImpl
		? (input, init) => options.fetchImpl!(input, init)
		: (input, init) => globalThis.fetch(input, init);
	const fallbackTitle = item.title?.trim() || item.domain || `Bookmark ${item._id}`;

	try {
		const response = await fetchImpl(item.link, {
			headers: BROWSER_HEADERS,
			redirect: "follow",
			signal: AbortSignal.timeout(15_000),
		});

		if (!response.ok) {
			const bodyHtml = buildFallbackBody(item, `Origin returned HTTP ${response.status}`);
			const html = wrapCleanHtmlDocument({
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: item.link,
				tags: item.tags,
				bodyHtml,
			});
			return {
				html,
				bodyHtml,
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: item.link,
				tags: item.tags,
				cacheable: response.status >= 400 && response.status < 500 && response.status !== 429,
			};
		}

		const contentType = response.headers.get("Content-Type") ?? "";
		if (
			contentType &&
			!contentType.includes("text/html") &&
			!contentType.includes("application/xhtml+xml") &&
			!contentType.includes("text/plain")
		) {
			const bodyHtml = buildFallbackBody(item, `Non-HTML content type: ${contentType.split(";")[0]}`);
			const html = wrapCleanHtmlDocument({
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: item.link,
				tags: item.tags,
				bodyHtml,
			});
			return {
				html,
				bodyHtml,
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: item.link,
				tags: item.tags,
				cacheable: true,
			};
		}

		const bytes = await readBoundedBytes(response, MAX_HTML_BYTES);
		const rawHtml = decodeHtmlBytes(bytes, contentType);
		const finalUrl = response.url || item.link;

		const { document } = parseHTML(rawHtml);
		const docLang = document.documentElement?.getAttribute("lang") ?? null;
		resolveRelativeUrls(document, finalUrl);

		const parsed = new Readability(document).parse();
		if (!parsed || !parsed.content || (parsed.textContent?.trim().length ?? 0) < 40) {
			const bodyHtml = buildFallbackBody(item, "Page requires client-side JavaScript or has minimal text");
			const html = wrapCleanHtmlDocument({
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: finalUrl,
				lang: docLang,
				tags: item.tags,
				bodyHtml,
			});
			return {
				html,
				bodyHtml,
				title: fallbackTitle,
				byline: item.domain,
				domain: item.domain,
				savedDate: item.created,
				sourceUrl: finalUrl,
				lang: docLang,
				tags: item.tags,
				cacheable: false,
			};
		}

		const finalTitle = parsed.title?.trim() || fallbackTitle;
		const cleanBodyHtml = options.inlineImages
			? await inlineArticleImages(parsed.content, fetchImpl)
			: parsed.content;
		const byline = parsed.byline || parsed.siteName || item.domain;
		const lang = parsed.lang || docLang;

		const html = wrapCleanHtmlDocument({
			title: finalTitle,
			byline,
			domain: item.domain,
			savedDate: item.created,
			sourceUrl: finalUrl,
			lang,
			tags: item.tags,
			bodyHtml: cleanBodyHtml,
		});

		return {
			html,
			bodyHtml: cleanBodyHtml,
			title: finalTitle,
			byline,
			excerpt: item.excerpt?.trim() || parsed.excerpt?.trim() || null,
			domain: item.domain,
			savedDate: item.created,
			sourceUrl: finalUrl,
			lang,
			tags: item.tags,
			cacheable: true,
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : "Network error";
		const bodyHtml = buildFallbackBody(item, reason);
		const html = wrapCleanHtmlDocument({
			title: fallbackTitle,
			byline: item.domain,
			domain: item.domain,
			savedDate: item.created,
			sourceUrl: item.link,
			tags: item.tags,
			bodyHtml,
		});
		return {
			html,
			bodyHtml,
			title: fallbackTitle,
			byline: item.domain,
			domain: item.domain,
			savedDate: item.created,
			sourceUrl: item.link,
			tags: item.tags,
			cacheable: false,
		};
	}
}

export function buildContentDisposition(title: string, id: number, ext: "html" | "epub" = "html"): string {
	const cleaned = title
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-zA-Z0-9._ -]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 90);
	const asciiName = `${cleaned || `article-${id}`}.${ext}`;
	const utf8Title = `${title.replace(/[/\\:*?"<>|\r\n]+/g, " ").trim().slice(0, 100) || `article-${id}`}.${ext}`;
	const encodedUtf8 = encodeURIComponent(utf8Title).replace(/'/g, "%27");
	return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedUtf8}`;
}
