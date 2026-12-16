import { verifyBasicAuth } from "./auth.ts";
import { buildArticleEpub } from "./epub.ts";
import { buildContentDisposition, extractArticleHtml } from "./extractor.ts";
import {
	buildAcquisitionFeed,
	buildNavigationFeed,
	OPDS_ACQUISITION_TYPE,
	OPDS_NAVIGATION_TYPE,
	type NavigationEntry,
} from "./opds.ts";
import { RaindropApiError, RaindropClient } from "./raindrop.ts";

const PAGE_SIZE = 50;
const CACHE_KEY_PREFIX = "article:v1:";

interface CachedArticleMetadata {
	titleEncoded?: string;
}

function parsePageParam(url: URL): number {
	const raw = Number.parseInt(url.searchParams.get("page") ?? "0", 10);
	return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function buildPageUrl(url: URL, page: number): string {
	const copy = new URL(url.toString());
	copy.searchParams.set("page", String(page));
	return copy.toString();
}

function xmlResponse(xml: string, contentType: string): Response {
	return new Response(xml, {
		status: 200,
		headers: {
			"Content-Type": contentType,
			"Cache-Control": "private, no-store",
		},
	});
}

async function handleRootOpds(url: URL, client: RaindropClient): Promise<Response> {
	const origin = url.origin;
	const collections = await client.listCollections();

	const entries: NavigationEntry[] = [
		{
			id: "urn:raindrop:feed:articles-only",
			title: "📄 Articles Only",
			href: `${origin}/opds/articles`,
			kind: "acquisition",
			summary: "Saved items detected as readable web articles (type:article)",
		},
		{
			id: "urn:raindrop:feed:all",
			title: "📚 All Bookmarks",
			href: `${origin}/opds/collection/0`,
			kind: "acquisition",
			summary: "Every saved bookmark across your Raindrop account",
		},
		{
			id: "urn:raindrop:feed:unsorted",
			title: "📥 Unsorted",
			href: `${origin}/opds/collection/-1`,
			kind: "acquisition",
			summary: "Bookmarks not yet assigned to a folder",
		},
		{
			id: "urn:raindrop:nav:tags",
			title: "🏷️ Browse by Tag",
			href: `${origin}/opds/tags`,
			kind: "navigation",
			summary: "Filter your saved bookmarks by tag",
		},
	];

	for (const col of collections) {
		entries.push({
			id: `urn:raindrop:collection:${col.id}`,
			title: `📁 ${col.fullTitle} (${col.count})`,
			href: `${origin}/opds/collection/${col.id}`,
			kind: "acquisition",
			summary: `${col.count} saved bookmark${col.count === 1 ? "" : "s"}`,
		});
	}

	const xml = buildNavigationFeed({
		id: "urn:raindrop:opds:root",
		title: "Raindrop.io Library",
		selfHref: url.toString(),
		origin,
		entries,
	});
	return xmlResponse(xml, OPDS_NAVIGATION_TYPE);
}

async function handleCollectionsNav(url: URL, client: RaindropClient): Promise<Response> {
	const origin = url.origin;
	const collections = await client.listCollections();
	const entries: NavigationEntry[] = collections.map((col) => ({
		id: `urn:raindrop:collection:${col.id}`,
		title: `${col.fullTitle} (${col.count})`,
		href: `${origin}/opds/collection/${col.id}`,
		kind: "acquisition",
		summary: `${col.count} item${col.count === 1 ? "" : "s"}`,
	}));

	const xml = buildNavigationFeed({
		id: "urn:raindrop:opds:collections",
		title: "Raindrop Collections",
		selfHref: url.toString(),
		origin,
		entries,
	});
	return xmlResponse(xml, OPDS_NAVIGATION_TYPE);
}

async function handleTagsNav(url: URL, client: RaindropClient): Promise<Response> {
	const origin = url.origin;
	const tags = await client.listTags();
	const entries: NavigationEntry[] = tags.map((tag) => ({
		id: `urn:raindrop:tag:${tag._id}`,
		title: `#${tag._id} (${tag.count})`,
		href: `${origin}/opds/tag/${encodeURIComponent(tag._id)}`,
		kind: "acquisition",
		summary: `${tag.count} bookmark${tag.count === 1 ? "" : "s"} tagged #${tag._id}`,
	}));

	const xml = buildNavigationFeed({
		id: "urn:raindrop:opds:tags",
		title: "Raindrop Tags",
		selfHref: url.toString(),
		origin,
		entries,
	});
	return xmlResponse(xml, OPDS_NAVIGATION_TYPE);
}

async function handleAcquisitionListing(params: {
	url: URL;
	client: RaindropClient;
	feedId: string;
	title: string;
	collectionId: number;
	search?: string;
}): Promise<Response> {
	const page = parsePageParam(params.url);
	const { items, count } = await params.client.listRaindrops({
		collectionId: params.collectionId,
		page,
		perPage: PAGE_SIZE,
		search: params.search,
	});

	const hasNext = items.length === PAGE_SIZE && (page + 1) * PAGE_SIZE < count;
	const hasPrev = page > 0;

	const xml = buildAcquisitionFeed({
		id: params.feedId,
		title: params.title,
		selfHref: params.url.toString(),
		origin: params.url.origin,
		items,
		nextHref: hasNext ? buildPageUrl(params.url, page + 1) : undefined,
		prevHref: hasPrev ? buildPageUrl(params.url, page - 1) : undefined,
	});
	return xmlResponse(xml, OPDS_ACQUISITION_TYPE);
}

async function handleArticleDownload(
	id: number,
	format: "html" | "epub",
	url: URL,
	env: Env,
	ctx: ExecutionContext,
	client: RaindropClient,
): Promise<Response> {
	const forceRefresh = url.searchParams.get("refresh") === "1";
	const inlineParam = url.searchParams.get("images");
	const inlineImages =
		inlineParam !== null
			? inlineParam !== "0" && inlineParam !== "false"
			: env.INLINE_IMAGES === "true";

	const cacheKey = `${CACHE_KEY_PREFIX}${format}:${id}:img=${inlineImages ? "1" : "0"}`;
	const contentType = format === "epub" ? "application/epub+zip" : "text/html; charset=utf-8";

	if (!forceRefresh) {
		const cached =
			format === "epub"
				? await env.ARTICLE_CACHE.getWithMetadata<CachedArticleMetadata>(cacheKey, "arrayBuffer")
				: await env.ARTICLE_CACHE.getWithMetadata<CachedArticleMetadata>(cacheKey, "text");
		if (cached.value) {
			const cachedTitle = cached.metadata?.titleEncoded
				? decodeURIComponent(cached.metadata.titleEncoded)
				: `article-${id}`;
			return new Response(cached.value, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					"Content-Disposition": buildContentDisposition(cachedTitle, id, format),
					"X-Cache": "HIT",
				},
			});
		}
	}

	const item = await client.getRaindrop(id);
	const extracted = await extractArticleHtml(item, {
		inlineImages,
		imageMode: format === "epub" ? "assets" : "data-uri",
	});
	const payload: string | ArrayBuffer =
		format === "epub" ? (await buildArticleEpub(item, extracted)).slice().buffer : extracted.html;

	const ttlSeconds = Number.parseInt(env.CACHE_TTL_SECONDS || "2592000", 10);
	const validTtl = Number.isFinite(ttlSeconds) && ttlSeconds >= 60 ? ttlSeconds : 2_592_000;

	if (extracted.cacheable) {
		ctx.waitUntil(
			env.ARTICLE_CACHE.put(cacheKey, payload, {
				expirationTtl: validTtl,
				metadata: {
					titleEncoded: encodeURIComponent(extracted.title),
				} satisfies CachedArticleMetadata,
			}),
		);
	} else if ((extracted.transientImageFailures ?? 0) > 0) {
		console.warn(
			JSON.stringify({
				message: "skipping KV cache due to transient image fetch failures",
				bookmarkId: id,
				format,
				transientImageFailures: extracted.transientImageFailures,
			}),
		);
	}

	const autoTag = env.AUTO_TAG_ON_DOWNLOAD?.trim();
	if (autoTag) {
		ctx.waitUntil(
			client.appendTag(item._id, item.tags, autoTag).catch((err: unknown) => {
				console.error(
					JSON.stringify({
						message: "auto-tag failed",
						bookmarkId: item._id,
						error: err instanceof Error ? err.message : String(err),
					}),
				);
			}),
		);
	}

	return new Response(payload, {
		status: 200,
		headers: {
			"Content-Type": contentType,
			"Content-Disposition": buildContentDisposition(extracted.title, id, format),
			"X-Cache": "MISS",
		},
	});
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const pathname = url.pathname;

		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
		}

		// Public lightweight health check
		if (pathname === "/health") {
			return Response.json({ status: "ok", service: "raindrop-opds" });
		}

		const authFailure = await verifyBasicAuth(request, env.OPDS_AUTH_USER, env.OPDS_AUTH_PASS);
		if (authFailure) {
			return authFailure;
		}

		console.log(
			JSON.stringify({
				message: "opds request",
				method: request.method,
				path: pathname,
			}),
		);

		try {
			if (pathname === "/") {
				return Response.redirect(`${url.origin}/opds`, 302);
			}

			const client = new RaindropClient(env.RAINDROP_TOKEN);

			if (pathname === "/opds" || pathname === "/opds/") {
				return await handleRootOpds(url, client);
			}

			if (pathname === "/opds/collections") {
				return await handleCollectionsNav(url, client);
			}

			if (pathname === "/opds/tags") {
				return await handleTagsNav(url, client);
			}

			if (pathname === "/opds/articles") {
				return await handleAcquisitionListing({
					url,
					client,
					feedId: "urn:raindrop:feed:articles-only",
					title: "Articles Only",
					collectionId: 0,
					search: "type:article",
				});
			}

			if (pathname === "/opds/search") {
				const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
				return await handleAcquisitionListing({
					url,
					client,
					feedId: `urn:raindrop:search:${encodeURIComponent(q)}`,
					title: q ? `Search: ${q}` : "All Bookmarks",
					collectionId: 0,
					search: q || undefined,
				});
			}

			const collectionMatch = pathname.match(/^\/opds\/collection\/(-?\d+)$/);
			if (collectionMatch) {
				const collectionId = Number.parseInt(collectionMatch[1], 10);
				const colInfo = await client.getCollection(collectionId);
				return await handleAcquisitionListing({
					url,
					client,
					feedId: `urn:raindrop:collection:${collectionId}`,
					title: colInfo.title,
					collectionId,
				});
			}

			const tagMatch = pathname.match(/^\/opds\/tag\/([^/]+)$/);
			if (tagMatch) {
				const rawTag = decodeURIComponent(tagMatch[1]);
				const searchQuery = rawTag.includes(" ") ? `#"${rawTag}"` : `#${rawTag}`;
				return await handleAcquisitionListing({
					url,
					client,
					feedId: `urn:raindrop:tag:${rawTag}`,
					title: `Tag: #${rawTag}`,
					collectionId: 0,
					search: searchQuery,
				});
			}

			const articleMatch = pathname.match(/^\/article\/(\d+)\.(html|epub)$/);
			if (articleMatch) {
				const articleId = Number.parseInt(articleMatch[1], 10);
				const format = articleMatch[2] as "html" | "epub";
				return await handleArticleDownload(articleId, format, url, env, ctx, client);
			}

			return Response.json({ error: "Not found" }, { status: 404 });
		} catch (error) {
			const status = error instanceof RaindropApiError && error.status === 404 ? 404 : 502;
			const message = error instanceof Error ? error.message : String(error);
			console.error(
				JSON.stringify({
					message: "request error",
					path: pathname,
					status,
					error: message,
				}),
			);
			return Response.json(
				{ error: status === 404 ? "Bookmark not found" : "Upstream service error" },
				{ status },
			);
		}
	},
} satisfies ExportedHandler<Env>;
