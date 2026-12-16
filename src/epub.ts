import { strToU8, zipSync, type Zippable } from "fflate";
import { parseHTML } from "linkedom";
import {
	detectImageFormat,
	escapeHtml,
	IMAGE_ACCEPT_HEADER,
	readBoundedBytes,
	type EmbeddedImageAsset,
	type ExtractedArticleResult,
} from "./extractor.ts";
import { escapeXml } from "./opds.ts";
import type { RaindropItem } from "./raindrop.ts";

const MAX_COVER_BYTES = 2 * 1024 * 1024; // 2 MB cap for cover image

interface CoverAsset {
	filename: string;
	mediaType: string;
	data: Uint8Array;
}

const SVG_CAMEL_TAGS: Record<string, string> = {
	altglyph: "altGlyph",
	altglyphdef: "altGlyphDef",
	altglyphitem: "altGlyphItem",
	animatecolor: "animateColor",
	animatemotion: "animateMotion",
	animatetransform: "animateTransform",
	clippath: "clipPath",
	feblend: "feBlend",
	fecolormatrix: "feColorMatrix",
	fecomponenttransfer: "feComponentTransfer",
	fecomposite: "feComposite",
	feconvolvematrix: "feConvolveMatrix",
	fediffuselighting: "feDiffuseLighting",
	fedisplacementmap: "feDisplacementMap",
	fedistantlight: "feDistantLight",
	fedropshadow: "feDropShadow",
	feflood: "feFlood",
	fefunca: "feFuncA",
	fefuncb: "feFuncB",
	fefuncg: "feFuncG",
	fefuncr: "feFuncR",
	fegaussianblur: "feGaussianBlur",
	feimage: "feImage",
	femerge: "feMerge",
	femergenode: "feMergeNode",
	femorphology: "feMorphology",
	feoffset: "feOffset",
	fepointlight: "fePointLight",
	fespecularlighting: "feSpecularLighting",
	fespotlight: "feSpotLight",
	fetile: "feTile",
	feturbulence: "feTurbulence",
	foreignobject: "foreignObject",
	glyphref: "glyphRef",
	lineargradient: "linearGradient",
	radialgradient: "radialGradient",
	textpath: "textPath",
};

const SVG_CAMEL_ATTRS: Record<string, string> = {
	attributename: "attributeName",
	attributetype: "attributeType",
	basefrequency: "baseFrequency",
	calcmode: "calcMode",
	clippathunits: "clipPathUnits",
	diffuseconstant: "diffuseConstant",
	edgemode: "edgeMode",
	filterunits: "filterUnits",
	gradienttransform: "gradientTransform",
	gradientunits: "gradientUnits",
	kernelmatrix: "kernelMatrix",
	kernelunitlength: "kernelUnitLength",
	keypoints: "keyPoints",
	keysplines: "keySplines",
	keytimes: "keyTimes",
	lengthadjust: "lengthAdjust",
	limitingconeangle: "limitingConeAngle",
	markerheight: "markerHeight",
	markerunits: "markerUnits",
	markerwidth: "markerWidth",
	maskcontentunits: "maskContentUnits",
	maskunits: "maskUnits",
	numoctaves: "numOctaves",
	pathlength: "pathLength",
	patterncontentunits: "patternContentUnits",
	patterntransform: "patternTransform",
	patternunits: "patternUnits",
	pointsatx: "pointsAtX",
	pointsaty: "pointsAtY",
	pointsatz: "pointsAtZ",
	preservealpha: "preserveAlpha",
	preserveaspectratio: "preserveAspectRatio",
	primitiveunits: "primitiveUnits",
	refx: "refX",
	refy: "refY",
	repeatcount: "repeatCount",
	repeatdur: "repeatDur",
	requiredextensions: "requiredExtensions",
	requiredfeatures: "requiredFeatures",
	specularconstant: "specularConstant",
	specularexponent: "specularExponent",
	spreadmethod: "spreadMethod",
	startoffset: "startOffset",
	stddeviation: "stdDeviation",
	stitchtiles: "stitchTiles",
	surfacescale: "surfaceScale",
	systemlanguage: "systemLanguage",
	tablevalues: "tableValues",
	targetx: "targetX",
	targety: "targetY",
	textlength: "textLength",
	viewbox: "viewBox",
	viewtarget: "viewTarget",
	xchannelselector: "xChannelSelector",
	ychannelselector: "yChannelSelector",
	zoomandpan: "zoomAndPan",
};

function decodeBase64ToBytes(b64: string): Uint8Array | null {
	try {
		const binary = atob(b64.replace(/\s+/g, ""));
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	} catch {
		return null;
	}
}

function wrapTextLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
	const words = text.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return ["Saved Article"];
	const lines: string[] = [];
	let current = "";

	for (const word of words) {
		const candidate = current ? `${current} ${word}` : word;
		if (candidate.length <= maxCharsPerLine) {
			current = candidate;
		} else {
			if (current) {
				lines.push(current);
				if (lines.length >= maxLines) break;
				current = word.slice(0, maxCharsPerLine);
			} else {
				lines.push(word.slice(0, maxCharsPerLine));
				if (lines.length >= maxLines) break;
				current = "";
			}
		}
	}
	if (current && lines.length < maxLines) {
		lines.push(current);
	}
	if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
		lines[maxLines - 1] = `${lines[maxLines - 1].replace(/\s+\S*$/, "")}…`;
	}
	return lines;
}

/**
 * Generates an e-ink-optimized SVG cover card when an article has no cover image.
 * KOReader's RenderImage supports SVG natively via crengine.
 */
export function generateFallbackCoverSvg(params: {
	title: string;
	byline?: string | null;
	domain?: string;
	savedDate?: string;
	tags?: string[];
}): Uint8Array {
	const domainLabel = (params.domain || "WEB ARTICLE").toUpperCase().slice(0, 36);
	const titleLines = wrapTextLines(params.title, 22, 6);
	const bylineText = params.byline?.trim() ? params.byline.trim().slice(0, 42) : "";
	const dateText = params.savedDate ? params.savedDate.slice(0, 10) : "";
	const tagsText =
		params.tags && params.tags.length > 0
			? params.tags
					.slice(0, 4)
					.map((t) => `#${t}`)
					.join("  ")
					.slice(0, 48)
			: "";

	const titleStartY = 230;
	const lineHeight = 54;
	const titleTspans = titleLines
		.map(
			(line, idx) =>
				`    <text x="56" y="${titleStartY + idx * lineHeight}" font-family="Georgia, serif" font-size="40" font-weight="bold" fill="#111111">${escapeXml(line)}</text>`,
		)
		.join("\n");

	const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800">
  <rect width="600" height="800" fill="#ffffff" />
  <rect x="24" y="24" width="552" height="752" fill="none" stroke="#111111" stroke-width="4" />
  <rect x="34" y="34" width="532" height="732" fill="none" stroke="#111111" stroke-width="1" />
  <rect x="56" y="64" width="488" height="44" fill="#111111" />
  <text x="72" y="93" font-family="sans-serif" font-size="18" font-weight="bold" letter-spacing="2" fill="#ffffff">${escapeXml(domainLabel)}</text>
  <line x1="56" y1="142" x2="180" y2="142" stroke="#111111" stroke-width="4" />
${titleTspans}
  <line x1="56" y1="620" x2="544" y2="620" stroke="#111111" stroke-width="2" />
  ${bylineText ? `<text x="56" y="660" font-family="sans-serif" font-size="22" font-weight="bold" fill="#222222">${escapeXml(bylineText)}</text>` : ""}
  ${dateText ? `<text x="56" y="694" font-family="sans-serif" font-size="18" fill="#444444">Saved ${escapeXml(dateText)}</text>` : ""}
  ${tagsText ? `<text x="56" y="730" font-family="monospace" font-size="16" fill="#333333">${escapeXml(tagsText)}</text>` : ""}
  <text x="544" y="730" text-anchor="end" font-family="sans-serif" font-size="14" letter-spacing="1" fill="#555555">RAINDROP OPDS</text>
</svg>
`;
	return strToU8(svg);
}

async function resolveCoverAsset(
	item: RaindropItem,
	extracted: ExtractedArticleResult,
	fetchImpl: typeof fetch,
): Promise<CoverAsset> {
	const coverUrl = item.cover?.trim();
	if (coverUrl && (coverUrl.startsWith("https://") || coverUrl.startsWith("http://"))) {
		try {
			const headers: Record<string, string> = {
				"User-Agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
				Accept: IMAGE_ACCEPT_HEADER,
			};
			if (extracted.sourceUrl.startsWith("https://") || extracted.sourceUrl.startsWith("http://")) {
				headers.Referer = extracted.sourceUrl;
			}
			const res = await fetchImpl(coverUrl, {
				headers,
				redirect: "follow",
				signal: AbortSignal.timeout(5_000),
			});
			if (res.ok) {
				const contentLen = Number(res.headers.get("Content-Length") ?? "0");
				if (contentLen <= MAX_COVER_BYTES) {
					const bytes = await readBoundedBytes(res, MAX_COVER_BYTES);
					const fmt = detectImageFormat(bytes, res.headers.get("Content-Type"));
					if (fmt) {
						return {
							filename: `cover.${fmt.ext}`,
							mediaType: fmt.mediaType,
							data: bytes,
						};
					}
				}
			}
		} catch {
			// Fall back to generated SVG cover
		}
	}

	return {
		filename: "cover.svg",
		mediaType: "image/svg+xml",
		data: generateFallbackCoverSvg({
			title: extracted.title,
			byline: extracted.byline,
			domain: extracted.domain,
			savedDate: extracted.savedDate,
			tags: extracted.tags,
		}),
	};
}

/**
 * Converts an HTML fragment into well-formed XHTML5 suitable for EPUB content documents,
 * preserving case-sensitive SVG tags/attributes and unpacking any remaining base64 image
 * data URIs into EPUB manifest image assets.
 */
function htmlFragmentToXhtml(
	fragmentHtml: string,
	extraImages: EmbeddedImageAsset[],
	startingImageIndex: number,
): string {
	const { document } = parseHTML(`<div id="epub-root">${fragmentHtml}</div>`);
	const root = document.getElementById("epub-root");
	if (!root) return escapeHtml(fragmentHtml);

	const voidTags = new Set([
		"area",
		"base",
		"br",
		"col",
		"embed",
		"hr",
		"img",
		"input",
		"link",
		"meta",
		"param",
		"source",
		"track",
		"wbr",
	]);

	const dataUriToFilename = new Map<string, string>();
	let nextImageIndex = startingImageIndex;

	const promoteDataUriImage = (srcValue: string): string => {
		const existing = dataUriToFilename.get(srcValue);
		if (existing) return existing;

		const match = srcValue.match(/^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,(.+)$/i);
		if (!match) return srcValue;

		const bytes = decodeBase64ToBytes(match[2]);
		if (!bytes || bytes.byteLength === 0) return srcValue;

		const format = detectImageFormat(bytes, match[1]);
		if (!format) return srcValue;

		nextImageIndex += 1;
		const id = `img-${nextImageIndex}`;
		const filename = `images/${id}.${format.ext}`;
		extraImages.push({
			id,
			filename,
			mediaType: format.mediaType,
			data: bytes,
			sourceUrl: "data:",
		});
		dataUriToFilename.set(srcValue, filename);
		return filename;
	};

	type LinkedomElement = NonNullable<ReturnType<typeof document.getElementById>>;
	type LinkedomNode = LinkedomElement["childNodes"][number];

	const serializeNode = (node: LinkedomNode, inSvg: boolean): string => {
		if (node.nodeType === 3) {
			return escapeXml(node.textContent ?? "");
		}
		if (node.nodeType !== 1) {
			return "";
		}
		const el = node as LinkedomElement;
		const lowerTag = el.tagName.toLowerCase();
		// Skip custom/non-XHTML elements like script/style/noscript/iframe
		if (
			lowerTag === "script" ||
			lowerTag === "style" ||
			lowerTag === "noscript" ||
			lowerTag === "iframe"
		) {
			return "";
		}

		const isSvgContext = inSvg || lowerTag === "svg";
		const tag = isSvgContext ? (SVG_CAMEL_TAGS[lowerTag] ?? lowerTag) : lowerTag;

		let attrs = "";
		const seenAttrs = new Set<string>();
		let hasXmlns = false;

		for (const attr of Array.from(
			el.attributes as unknown as Array<{ name: string; value: string }>,
		)) {
			const rawName = attr.name;
			const lowerName = rawName.toLowerCase();
			// Strip invalid XML attribute names or event handlers
			if (!/^[a-z_:][a-z0-9_.:-]*$/i.test(rawName) || lowerName.startsWith("on")) continue;

			const name = isSvgContext ? (SVG_CAMEL_ATTRS[lowerName] ?? rawName) : lowerName;
			if (seenAttrs.has(name)) continue;
			seenAttrs.add(name);

			if (name === "xmlns") hasXmlns = true;

			let value = attr.value;
			if (!isSvgContext && lowerTag === "img" && lowerName === "src" && value.startsWith("data:")) {
				value = promoteDataUriImage(value);
			}

			attrs += ` ${name}="${escapeXml(value)}"`;
		}

		if (lowerTag === "svg" && !hasXmlns) {
			attrs += ' xmlns="http://www.w3.org/2000/svg"';
		}

		if (!isSvgContext && voidTags.has(tag)) {
			return `<${tag}${attrs} />`;
		}

		const childInSvg = lowerTag === "foreignobject" ? false : isSvgContext;
		const children = Array.from(el.childNodes)
			.map((child) => serializeNode(child, childInSvg))
			.join("");
		return `<${tag}${attrs}>${children}</${tag}>`;
	};

	return Array.from(root.childNodes)
		.map((child) => serializeNode(child, false))
		.join("");
}

export async function buildArticleEpub(
	item: RaindropItem,
	extracted: ExtractedArticleResult,
	fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<Uint8Array> {
	const cover = await resolveCoverAsset(item, extracted, fetchImpl);
	const bookUuid = `urn:raindrop:item:${item._id}`;
	const lang = (extracted.lang || "en").split(/[-_]/)[0] || "en";
	const author = extracted.byline?.trim() || extracted.domain || "Raindrop.io";
	const dateIso = extracted.savedDate
		? extracted.savedDate.slice(0, 10)
		: new Date().toISOString().slice(0, 10);

	const metaPieces: string[] = [];
	if (extracted.byline?.trim()) metaPieces.push(escapeXml(extracted.byline.trim()));
	if (extracted.domain?.trim()) metaPieces.push(escapeXml(extracted.domain.trim()));
	if (extracted.savedDate) metaPieces.push(escapeXml(extracted.savedDate.slice(0, 10)));

	const tagsHtml =
		extracted.tags && extracted.tags.length > 0
			? `<p class="article-tags">${extracted.tags.map((t) => `#${escapeXml(t)}`).join(" ")}</p>`
			: "";

	const existingImages = extracted.images ?? [];
	const promotedDataUriImages: EmbeddedImageAsset[] = [];
	const xhtmlBody = htmlFragmentToXhtml(
		extracted.bodyHtml,
		promotedDataUriImages,
		existingImages.length,
	);
	const allBodyImages = [...existingImages, ...promotedDataUriImages];

	const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

	const subjectsXml = (extracted.tags ?? [])
		.map((t) => `    <dc:subject>${escapeXml(t)}</dc:subject>`)
		.join("\n");

	const descParts: string[] = [];
	if (item.note?.trim()) descParts.push(`Note: ${item.note.trim()}`);
	const summaryText = item.excerpt?.trim() || extracted.excerpt?.trim();
	if (summaryText) descParts.push(summaryText);
	const description = descParts.join("\n\n");
	const descriptionXml = description
		? `    <dc:description>${escapeXml(description)}</dc:description>\n`
		: "";

	const imageManifestXml = allBodyImages
		.map(
			(img) =>
				`    <item id="${escapeXml(img.id)}" href="${escapeXml(img.filename)}" media-type="${escapeXml(img.mediaType)}" />`,
		)
		.join("\n");

	const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">${escapeXml(bookUuid)}</dc:identifier>
    <dc:title>${escapeXml(extracted.title)}</dc:title>
    <dc:creator>${escapeXml(author)}</dc:creator>
    <dc:language>${escapeXml(lang)}</dc:language>
    <dc:date>${escapeXml(dateIso)}</dc:date>
    <dc:source>${escapeXml(extracted.sourceUrl)}</dc:source>
${descriptionXml}${subjectsXml}
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}</meta>
    <meta name="cover" content="cover-image" />
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />
    <item id="style" href="style.css" media-type="text/css" />
    <item id="cover-image" href="${escapeXml(cover.filename)}" media-type="${escapeXml(cover.mediaType)}" properties="cover-image" />
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml" />
    <item id="article" href="article.xhtml" media-type="application/xhtml+xml" />${imageManifestXml ? `\n${imageManifestXml}` : ""}
  </manifest>
  <spine toc="ncx">
    <itemref idref="cover" />
    <itemref idref="article" />
  </spine>
  <guide>
    <reference type="cover" title="Cover" href="cover.xhtml" />
    <reference type="text" title="Article" href="article.xhtml" />
  </guide>
</package>
`;

	const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookUuid)}" />
    <meta name="dtb:depth" content="1" />
    <meta name="dtb:totalPageCount" content="0" />
    <meta name="dtb:maxPageNumber" content="0" />
  </head>
  <docTitle><text>${escapeXml(extracted.title)}</text></docTitle>
  <navMap>
    <navPoint id="navPoint-1" playOrder="1">
      <navLabel><text>Cover</text></navLabel>
      <content src="cover.xhtml" />
    </navPoint>
    <navPoint id="navPoint-2" playOrder="2">
      <navLabel><text>${escapeXml(extracted.title)}</text></navLabel>
      <content src="article.xhtml" />
    </navPoint>
  </navMap>
</ncx>
`;

	const coverXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8" />
  <title>Cover</title>
  <style type="text/css">
    body { margin: 0; padding: 0; text-align: center; }
    img { max-width: 100%; max-height: 100vh; object-fit: contain; }
  </style>
</head>
<body>
  <div><img src="${escapeXml(cover.filename)}" alt="Cover" /></div>
</body>
</html>
`;

	const styleCss = `body { line-height: 1.55; margin: 0; padding: 0.4em; }
header.article-header { margin-bottom: 1.25em; padding-bottom: 0.75em; border-bottom: 1px solid #888; }
header.article-header h1 { margin: 0 0 0.35em 0; line-height: 1.25; }
p.article-meta, p.article-source, p.article-tags { font-size: 0.88em; margin: 0.25em 0; }
img, figure { max-width: 100%; height: auto; }
pre, code { font-family: monospace; font-size: 0.9em; }
pre { white-space: pre-wrap; word-wrap: break-word; padding: 0.6em; border: 1px solid #999; }
blockquote { margin: 0.8em 0; padding-left: 0.9em; border-left: 3px solid #888; }
table { border-collapse: collapse; width: 100%; margin: 0.8em 0; }
th, td { border: 1px solid #888; padding: 0.35em 0.5em; text-align: left; }
`;

	const articleXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8" />
  <title>${escapeXml(extracted.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css" />
</head>
<body>
  <header class="article-header">
    <h1>${escapeXml(extracted.title)}</h1>
    ${metaPieces.length > 0 ? `<p class="article-meta">${metaPieces.join(" • ")}</p>` : ""}
    ${tagsHtml}
    <p class="article-source"><a href="${escapeXml(extracted.sourceUrl)}">${escapeXml(extracted.sourceUrl)}</a></p>
  </header>
  <main>
${xhtmlBody}
  </main>
</body>
</html>
`;

	const zipEntries: Zippable = {
		mimetype: [strToU8("application/epub+zip"), { level: 0 }],
		"META-INF/container.xml": strToU8(containerXml),
		"OEBPS/content.opf": strToU8(contentOpf),
		"OEBPS/toc.ncx": strToU8(tocNcx),
		"OEBPS/style.css": strToU8(styleCss),
		"OEBPS/cover.xhtml": strToU8(coverXhtml),
		[`OEBPS/${cover.filename}`]:
			cover.mediaType === "image/svg+xml" ? cover.data : [cover.data, { level: 0 }],
		"OEBPS/article.xhtml": strToU8(articleXhtml),
	};

	for (const img of allBodyImages) {
		zipEntries[`OEBPS/${img.filename}`] =
			img.mediaType === "image/svg+xml" ? img.data : [img.data, { level: 0 }];
	}

	return zipSync(zipEntries);
}
