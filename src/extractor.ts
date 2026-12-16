import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { RaindropItem } from "./raindrop.ts";

const MAX_HTML_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling for Worker memory
const MAX_INLINE_IMAGES = 25; // Up to 25 unique images (well within Workers subrequest limits)
const MAX_SINGLE_IMAGE_BYTES = 1.5 * 1024 * 1024; // 1.5 MB per image
const MAX_TOTAL_IMAGE_BYTES = 6 * 1024 * 1024; // 6 MB total raw image budget
const IMAGE_FETCH_TIMEOUT_MS = 8_000; // 8s timeout per image fetch
const IMAGE_FETCH_CONCURRENCY = 6;

export const IMAGE_ACCEPT_HEADER =
	"image/jpeg,image/png,image/webp,image/gif,image/svg+xml,*/*;q=0.5";

const BROWSER_HEADERS: Record<string, string> = {
	"User-Agent":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7",
};

export interface DetectedImageFormat {
	ext: string;
	mediaType: string;
}

export interface EmbeddedImageAsset {
	id: string;
	filename: string;
	mediaType: string;
	data: Uint8Array;
	sourceUrl: string;
}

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
	images?: EmbeddedImageAsset[];
	transientImageFailures?: number;
}

export interface ExtractOptions {
	inlineImages: boolean;
	imageMode?: "data-uri" | "assets";
	fetchImpl?: typeof fetch;
}

export class ResponseSizeLimitError extends Error {
	readonly maxBytes: number;
	constructor(maxBytes: number) {
		super(`Response exceeded ${maxBytes} bytes limit`);
		this.name = "ResponseSizeLimitError";
		this.maxBytes = maxBytes;
	}
}

export function detectImageFormat(
	bytes: Uint8Array,
	contentTypeHeader: string | null,
): DetectedImageFormat | null {
	if (bytes.length < 4) return null;
	// Explicitly reject AVIF ISO-BMFF boxes (....ftypavif / ....ftypavis)
	if (
		bytes.length >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70 &&
		bytes[8] === 0x61 &&
		bytes[9] === 0x76 &&
		bytes[10] === 0x69 &&
		(bytes[11] === 0x66 || bytes[11] === 0x73)
	) {
		return null;
	}
	// JPEG: FF D8 FF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { ext: "jpg", mediaType: "image/jpeg" };
	}
	// PNG: 89 50 4E 47
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return { ext: "png", mediaType: "image/png" };
	}
	// GIF: GIF8
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return { ext: "gif", mediaType: "image/gif" };
	}
	// WebP: RIFF....WEBP
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return { ext: "webp", mediaType: "image/webp" };
	}
	// SVG: <svg or <?xml / <!-- / <!DOCTYPE svg ... <svg
	const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 512)).trimStart();
	const headLower = head.toLowerCase();
	if (
		headLower.startsWith("<svg") ||
		((headLower.startsWith("<?xml") ||
			headLower.startsWith("<!--") ||
			headLower.startsWith("<!doctype svg")) &&
			headLower.includes("<svg"))
	) {
		return { ext: "svg", mediaType: "image/svg+xml" };
	}

	// Reject obvious HTML error pages even if mislabeled by Content-Type
	if (headLower.startsWith("<!doctype html") || headLower.startsWith("<html")) {
		return null;
	}

	const ct = (contentTypeHeader ?? "").split(";")[0].trim().toLowerCase();
	if (ct === "image/jpeg" || ct === "image/jpg") return { ext: "jpg", mediaType: "image/jpeg" };
	if (ct === "image/png") return { ext: "png", mediaType: "image/png" };
	if (ct === "image/webp") return { ext: "webp", mediaType: "image/webp" };
	if (ct === "image/gif") return { ext: "gif", mediaType: "image/gif" };
	if (ct === "image/svg+xml") return { ext: "svg", mediaType: "image/svg+xml" };
	return null;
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
					throw new ResponseSizeLimitError(maxBytes);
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

function isPlaceholderSrc(src: string | null | undefined): boolean {
	const trimmed = (src ?? "").trim();
	if (!trimmed) return true;
	return trimmed.toLowerCase().startsWith("data:");
}

function isTrackingPixel(img: LinkedomElement): boolean {
	const width = img.getAttribute("width")?.trim();
	const height = img.getAttribute("height")?.trim();
	if (width === "1" && height === "1") return true;
	const style = (img.getAttribute("style") ?? "").toLowerCase().replace(/\s+/g, "");
	return style.includes("display:none") || style.includes("visibility:hidden");
}

function pickUrlFromSrcset(srcset: string): string | null {
	const trimmed = srcset.trim();
	if (!trimmed) return null;

	// Split candidates without breaking commas inside Substack/Cloudinary/Cloudflare transform URLs.
	const rawCandidates = trimmed.split(/(?:(?<=\s\d+(?:\.\d+)?[wx])\s*,\s*|,\s+)/);
	const parsed: Array<{ url: string; width?: number; density?: number }> = [];

	for (const entry of rawCandidates) {
		const parts = entry.trim().split(/\s+/);
		const url = parts[0]?.replace(/,+$/, "") ?? "";
		if (!url || isPlaceholderSrc(url)) continue;

		const descriptor = parts[1];
		if (descriptor) {
			const wMatch = descriptor.match(/^(\d+)w$/i);
			if (wMatch) {
				parsed.push({ url, width: Number.parseInt(wMatch[1], 10) });
				continue;
			}
			const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
			if (xMatch) {
				parsed.push({ url, density: Number.parseFloat(xMatch[1]) });
				continue;
			}
		}
		parsed.push({ url });
	}

	if (parsed.length === 0) return null;

	const withWidth = parsed.filter(
		(c): c is { url: string; width: number } => c.width !== undefined,
	);
	if (withWidth.length > 0) {
		const eInkTarget = 1200;
		const withinTarget = withWidth
			.filter((c) => c.width <= eInkTarget)
			.sort((a, b) => b.width - a.width);
		if (withinTarget.length > 0) return withinTarget[0].url;
		return withWidth.sort((a, b) => a.width - b.width)[0].url;
	}

	const withDensity = parsed.filter(
		(c): c is { url: string; density: number } => c.density !== undefined,
	);
	if (withDensity.length > 0) {
		const within2x = withDensity
			.filter((c) => c.density <= 2)
			.sort((a, b) => b.density - a.density);
		if (within2x.length > 0) return within2x[0].url;
		return withDensity.sort((a, b) => a.density - b.density)[0].url;
	}

	return parsed[0].url;
}

function getDirectLazySrc(img: LinkedomElement): string | null {
	const attrs = [
		"data-src",
		"data-original",
		"data-lazy-src",
		"data-lazy",
		"data-orig-file",
		"data-large-file",
	];
	for (const attr of attrs) {
		const val = img.getAttribute(attr)?.trim();
		if (val && !isPlaceholderSrc(val)) {
			return val;
		}
	}
	return null;
}

function getImgCandidateSrc(img: LinkedomElement): string | null {
	const direct = getDirectLazySrc(img);
	if (direct) return direct;
	const dataSrcset = pickUrlFromSrcset(img.getAttribute("data-srcset") ?? "");
	if (dataSrcset) return dataSrcset;
	return pickUrlFromSrcset(img.getAttribute("srcset") ?? "");
}

function unwrapNoscriptImages(doc: LinkedomDocument): void {
	for (const node of Array.from(doc.querySelectorAll("noscript"))) {
		const noscript = node as LinkedomElement;
		const parent = noscript.parentNode;
		if (!parent) continue;

		const pictures = Array.from(noscript.querySelectorAll("picture")) as LinkedomElement[];
		const imgs = (Array.from(noscript.querySelectorAll("img")) as LinkedomElement[]).filter(
			(img) => !isTrackingPixel(img) && !img.closest("picture"),
		);

		const usablePictures = pictures.filter((pic) => {
			const picImg = pic.querySelector("img");
			return picImg ? !isTrackingPixel(picImg) : pic.querySelector("source") !== null;
		});

		const replacements: LinkedomElement[] = [...usablePictures, ...imgs];
		if (replacements.length === 0) continue;

		const prev = noscript.previousElementSibling;
		const prevTag = prev?.tagName.toLowerCase();
		const prevImg =
			prevTag === "img"
				? prev
				: prevTag === "picture"
					? (prev?.querySelector("img") ?? null)
					: null;

		if (prev && prevImg && replacements.length === 1) {
			const prevSrc = prevImg.getAttribute("src") ?? "";
			const prevHasRealOrLazy = !isPlaceholderSrc(prevSrc) || getImgCandidateSrc(prevImg) !== null;
			if (!prevHasRealOrLazy) {
				parent.insertBefore(replacements[0], prev);
				prev.remove();
			}
			// If prev already has a real/lazy src, drop the duplicate <noscript> fallback
			noscript.remove();
			continue;
		}

		for (const el of replacements) {
			parent.insertBefore(el, noscript);
		}
		noscript.remove();
	}
}

function pickBestSourceUrl(picture: LinkedomElement): string | null {
	const sources = Array.from(picture.querySelectorAll("source")) as LinkedomElement[];
	const scored: Array<{ url: string; priority: number }> = [];

	for (const source of sources) {
		const type = (source.getAttribute("type") ?? "").split(";")[0].trim().toLowerCase();
		if (type === "image/avif" || type === "image/jxl") continue;
		const srcset = source.getAttribute("srcset") ?? source.getAttribute("data-srcset") ?? "";
		const url = pickUrlFromSrcset(srcset);
		if (!url) continue;
		if (!type && /\.avif(?:[?#]|$)/i.test(url)) continue;

		let priority = 3;
		if (type === "image/jpeg" || type === "image/png") priority = 0;
		else if (type === "image/webp" || type === "image/gif") priority = 1;
		else if (!type) priority = 2;

		scored.push({ url, priority });
	}

	if (scored.length === 0) return null;
	scored.sort((a, b) => a.priority - b.priority);
	return scored[0].url;
}

function unwrapPictures(doc: LinkedomDocument): void {
	for (const node of Array.from(doc.querySelectorAll("picture"))) {
		const picture = node as LinkedomElement;
		const parent = picture.parentNode;
		if (!parent) continue;

		let img = picture.querySelector("img");
		const imgHasUsableSrc =
			img !== null &&
			(!isPlaceholderSrc(img.getAttribute("src")) || getImgCandidateSrc(img) !== null);

		if (!imgHasUsableSrc) {
			const sourceUrl = pickBestSourceUrl(picture);
			if (sourceUrl) {
				if (!img) {
					img = doc.createElement("img") as LinkedomElement;
				}
				img.setAttribute("src", sourceUrl);
			}
		}

		if (img) {
			parent.insertBefore(img, picture);
		}
		picture.remove();
	}
}

function resolveRelativeUrls(doc: LinkedomDocument, baseUrl: string): void {
	// Unwrap <noscript> image fallbacks and <picture> wrappers before Readability inspects the DOM
	unwrapNoscriptImages(doc);
	unwrapPictures(doc);

	// Promote lazy-loaded image sources before Readability inspects them
	for (const node of doc.querySelectorAll("img")) {
		const img = node as LinkedomElement;
		const currentSrc = img.getAttribute("src") ?? "";
		const lazyCandidate = getImgCandidateSrc(img);
		if (lazyCandidate && isPlaceholderSrc(currentSrc)) {
			img.setAttribute("src", lazyCandidate);
		}
		const src = img.getAttribute("src")?.trim();
		if (src && !src.toLowerCase().startsWith("data:")) {
			try {
				img.setAttribute("src", new URL(src, baseUrl).href);
			} catch {
				// Ignore invalid relative URLs
			}
		}
		img.removeAttribute("srcset");
		img.removeAttribute("data-srcset");
		img.removeAttribute("sizes");
		img.removeAttribute("loading");
	}

	for (const node of doc.querySelectorAll("a[href]")) {
		const anchor = node as LinkedomElement;
		const href = anchor.getAttribute("href");
		if (
			href &&
			!href.startsWith("#") &&
			!href.startsWith("mailto:") &&
			!href.startsWith("javascript:")
		) {
			try {
				anchor.setAttribute("href", new URL(href, baseUrl).href);
			} catch {
				// Ignore invalid URLs
			}
		}
	}

	for (const node of doc.querySelectorAll(
		"script, style, noscript, iframe, form, button, dialog",
	)) {
		(node as LinkedomElement).remove();
	}
}

interface ImageFetchResult {
	url: string;
	bytes?: Uint8Array;
	format?: DetectedImageFormat;
	transientFailure?: boolean;
}

interface InlineImagesResult {
	html: string;
	images: EmbeddedImageAsset[];
	transientFailures: number;
}

function logImageSkip(details: {
	url: string;
	reason: string;
	status?: number;
	contentType?: string;
	bytes?: number;
	error?: string;
}): void {
	console.warn(
		JSON.stringify({
			message: "image inline skipped",
			...details,
		}),
	);
}

async function fetchSingleImage(
	url: string,
	pageUrl: string,
	fetchImpl: typeof fetch,
): Promise<ImageFetchResult> {
	try {
		const headers: Record<string, string> = {
			"User-Agent": BROWSER_HEADERS["User-Agent"],
			Accept: IMAGE_ACCEPT_HEADER,
		};
		if (pageUrl.startsWith("https://") || pageUrl.startsWith("http://")) {
			headers.Referer = pageUrl;
		}

		const res = await fetchImpl(url, {
			headers,
			redirect: "follow",
			signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
		});

		if (!res.ok) {
			const transient = res.status === 429 || res.status >= 500;
			logImageSkip({ url, reason: "http_error", status: res.status });
			return { url, transientFailure: transient };
		}

		const rawCt = res.headers.get("Content-Type");
		const ct = (rawCt ?? "").split(";")[0].trim().toLowerCase();
		if (ct === "image/avif" || ct === "image/jxl" || ct.startsWith("text/html")) {
			logImageSkip({ url, reason: "unsupported_format", contentType: ct });
			return { url };
		}

		const contentLen = Number(res.headers.get("Content-Length") ?? "0");
		if (contentLen > MAX_SINGLE_IMAGE_BYTES) {
			logImageSkip({ url, reason: "single_image_cap", bytes: contentLen });
			return { url };
		}

		const bytes = await readBoundedBytes(res, MAX_SINGLE_IMAGE_BYTES);
		if (bytes.byteLength === 0) {
			logImageSkip({ url, reason: "empty_body" });
			return { url };
		}

		const format = detectImageFormat(bytes, rawCt);
		if (!format) {
			logImageSkip({ url, reason: "unsupported_format", contentType: ct || "unknown" });
			return { url };
		}

		return { url, bytes, format };
	} catch (error) {
		if (error instanceof ResponseSizeLimitError) {
			logImageSkip({ url, reason: "single_image_cap", bytes: error.maxBytes });
			return { url };
		}
		const isTimeout =
			error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		logImageSkip({
			url,
			reason: isTimeout ? "timeout" : "network_error",
			error: error instanceof Error ? error.message : String(error),
		});
		return { url, transientFailure: true };
	}
}

async function inlineArticleImages(
	contentHtml: string,
	pageUrl: string,
	fetchImpl: typeof fetch,
	mode: "data-uri" | "assets",
): Promise<InlineImagesResult> {
	const { document } = parseHTML(`<div id="root">${contentHtml}</div>`);
	const root = document.getElementById("root");
	if (!root) return { html: contentHtml, images: [], transientFailures: 0 };

	// Deduplicate image URLs while preserving first-appearance document order
	const urlToImages = new Map<string, LinkedomElement[]>();
	for (const node of Array.from(root.querySelectorAll("img"))) {
		const img = node as LinkedomElement;
		const src = img.getAttribute("src")?.trim() ?? "";
		if (!src.startsWith("https://") && !src.startsWith("http://")) continue;
		const list = urlToImages.get(src);
		if (list) {
			list.push(img);
		} else {
			urlToImages.set(src, [img]);
		}
	}

	const uniqueUrls = Array.from(urlToImages.keys());
	if (uniqueUrls.length === 0) {
		return { html: root.innerHTML, images: [], transientFailures: 0 };
	}

	if (uniqueUrls.length > MAX_INLINE_IMAGES) {
		for (const skippedUrl of uniqueUrls.slice(MAX_INLINE_IMAGES)) {
			logImageSkip({ url: skippedUrl, reason: "max_images_cap" });
		}
	}

	const candidates = uniqueUrls.slice(0, MAX_INLINE_IMAGES);
	const results: Array<ImageFetchResult | undefined> = Array.from({ length: candidates.length });
	let cursor = 0;

	const workerCount = Math.min(IMAGE_FETCH_CONCURRENCY, candidates.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (true) {
				const idx = cursor++;
				if (idx >= candidates.length) break;
				results[idx] = await fetchSingleImage(candidates[idx], pageUrl, fetchImpl);
			}
		}),
	);

	// Allocate total byte budget deterministically in document order
	let totalBytesUsed = 0;
	let transientFailures = 0;
	let assetCounter = 0;
	const embeddedAssets: EmbeddedImageAsset[] = [];

	for (const result of results) {
		if (!result) continue;
		if (result.transientFailure) {
			transientFailures += 1;
			continue;
		}
		if (!result.bytes || !result.format) continue;

		if (totalBytesUsed + result.bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) {
			logImageSkip({ url: result.url, reason: "total_budget_cap", bytes: result.bytes.byteLength });
			continue;
		}

		totalBytesUsed += result.bytes.byteLength;
		const targets = urlToImages.get(result.url) ?? [];

		if (mode === "assets") {
			assetCounter += 1;
			const id = `img-${assetCounter}`;
			const filename = `images/${id}.${result.format.ext}`;
			embeddedAssets.push({
				id,
				filename,
				mediaType: result.format.mediaType,
				data: result.bytes,
				sourceUrl: result.url,
			});
			for (const img of targets) {
				img.setAttribute("src", filename);
			}
		} else {
			const dataUri = `data:${result.format.mediaType};base64,${toBase64(result.bytes)}`;
			for (const img of targets) {
				img.setAttribute("src", dataUri);
			}
		}
	}

	return {
		html: root.innerHTML,
		images: embeddedAssets,
		transientFailures,
	};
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
		blocks.push(
			`<blockquote><strong>Personal Note:</strong> ${escapeHtml(item.note.trim())}</blockquote>`,
		);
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
			const bodyHtml = buildFallbackBody(
				item,
				`Non-HTML content type: ${contentType.split(";")[0]}`,
			);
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
			const bodyHtml = buildFallbackBody(
				item,
				"Page requires client-side JavaScript or has minimal text",
			);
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
		const imageResult = options.inlineImages
			? await inlineArticleImages(
					parsed.content,
					finalUrl,
					fetchImpl,
					options.imageMode ?? "data-uri",
				)
			: { html: parsed.content, images: [], transientFailures: 0 };
		const cleanBodyHtml = imageResult.html;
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
			cacheable: imageResult.transientFailures === 0,
			images: imageResult.images,
			transientImageFailures: imageResult.transientFailures,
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

export function buildContentDisposition(
	title: string,
	id: number,
	ext: "html" | "epub" = "html",
): string {
	const cleaned = title
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-zA-Z0-9._ -]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 90);
	const asciiName = `${cleaned || `article-${id}`}.${ext}`;
	const utf8Title = `${
		title
			.replace(/[/\\:*?"<>|\r\n]+/g, " ")
			.trim()
			.slice(0, 100) || `article-${id}`
	}.${ext}`;
	const encodedUtf8 = encodeURIComponent(utf8Title).replace(/'/g, "%27");
	return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedUtf8}`;
}
