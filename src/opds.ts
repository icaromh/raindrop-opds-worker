import type { RaindropItem } from "./raindrop.ts";

export const OPDS_NAVIGATION_TYPE =
	"application/atom+xml;profile=opds-catalog;kind=navigation;charset=utf-8";
export const OPDS_ACQUISITION_TYPE =
	"application/atom+xml;profile=opds-catalog;kind=acquisition;charset=utf-8";

const NAV_LINK_TYPE = "application/atom+xml;profile=opds-catalog;kind=navigation";
const ACQ_LINK_TYPE = "application/atom+xml;profile=opds-catalog;kind=acquisition";

/**
 * Strips illegal XML 1.0 control characters and escapes special XML entities
 * so malformed web page titles never break KOReader's expat XML parser.
 */
export function escapeXml(input: string): string {
	return (
		input
			// Strip invalid XML 1.0 control chars (keep \t, \n, \r)
			// eslint-disable-next-line no-control-regex
			.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&apos;")
	);
}

function toIsoDate(value?: string): string {
	if (!value) return new Date().toISOString();
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

export interface NavigationEntry {
	id: string;
	title: string;
	href: string;
	kind: "navigation" | "acquisition";
	summary?: string;
	updated?: string;
}

export interface NavigationFeedOptions {
	id: string;
	title: string;
	selfHref: string;
	origin: string;
	entries: NavigationEntry[];
	updated?: string;
}

export function buildNavigationFeed(opts: NavigationFeedOptions): string {
	const updated = toIsoDate(opts.updated);
	const searchHref = `${opts.origin}/opds/search?q={searchTerms}`;

	const entriesXml = opts.entries
		.map((entry) => {
			const linkType = entry.kind === "navigation" ? NAV_LINK_TYPE : ACQ_LINK_TYPE;
			const entryUpdated = toIsoDate(entry.updated ?? updated);
			const summaryTag = entry.summary
				? `\n    <content type="text">${escapeXml(entry.summary)}</content>`
				: "";
			return `  <entry>
    <title>${escapeXml(entry.title)}</title>
    <id>${escapeXml(entry.id)}</id>
    <updated>${escapeXml(entryUpdated)}</updated>
    <link rel="subsection" href="${escapeXml(entry.href)}" type="${linkType}" />${summaryTag}
  </entry>`;
		})
		.join("\n");

	return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>${escapeXml(opts.id)}</id>
  <title>${escapeXml(opts.title)}</title>
  <updated>${escapeXml(updated)}</updated>
  <author>
    <name>Raindrop.io OPDS</name>
  </author>
  <link rel="self" href="${escapeXml(opts.selfHref)}" type="${NAV_LINK_TYPE}" />
  <link rel="start" href="${escapeXml(`${opts.origin}/opds`)}" type="${NAV_LINK_TYPE}" title="Home" />
  <link rel="search" href="${escapeXml(searchHref)}" type="application/atom+xml" title="Search Bookmarks" />
${entriesXml}
</feed>
`;
}

export interface AcquisitionFeedOptions {
	id: string;
	title: string;
	selfHref: string;
	origin: string;
	items: RaindropItem[];
	nextHref?: string;
	prevHref?: string;
}

function buildItemSummary(item: RaindropItem): string {
	const parts: string[] = [];
	const metaBits: string[] = [];
	if (item.type) metaBits.push(item.type);
	if (item.domain) metaBits.push(item.domain);
	if (item.created) {
		const dateOnly = item.created.slice(0, 10);
		if (dateOnly) metaBits.push(`Saved ${dateOnly}`);
	}
	if (metaBits.length > 0) {
		parts.push(`[${metaBits.join(" • ")}]`);
	}
	if (item.tags && item.tags.length > 0) {
		parts.push(`Tags: ${item.tags.map((t) => `#${t}`).join(" ")}`);
	}
	if (item.note?.trim()) {
		parts.push(`Note: ${item.note.trim()}`);
	}
	if (item.excerpt?.trim()) {
		parts.push(item.excerpt.trim());
	}
	parts.push(`URL: ${item.link}`);
	return parts.join("\n\n");
}

export function buildAcquisitionFeed(opts: AcquisitionFeedOptions): string {
	const latestDate = opts.items[0]?.lastUpdate ?? opts.items[0]?.created;
	const updated = toIsoDate(latestDate);
	const searchHref = `${opts.origin}/opds/search?q={searchTerms}`;

	const paginationLinks: string[] = [];
	if (opts.prevHref) {
		paginationLinks.push(
			`  <link rel="previous" href="${escapeXml(opts.prevHref)}" type="${ACQ_LINK_TYPE}" />`,
		);
	}
	if (opts.nextHref) {
		paginationLinks.push(
			`  <link rel="next" href="${escapeXml(opts.nextHref)}" type="${ACQ_LINK_TYPE}" />`,
		);
	}

	const entriesXml = opts.items
		.map((item) => {
			const itemTitle = item.title?.trim() || item.link;
			const author = item.domain?.trim() || "Web Article";
			const itemUpdated = toIsoDate(item.lastUpdate ?? item.created);
			const summary = buildItemSummary(item);
			const articleHref = `${opts.origin}/article/${item._id}.html`;
			const epubHref = `${opts.origin}/article/${item._id}.epub`;
			const coverXml =
				item.cover && (item.cover.startsWith("https://") || item.cover.startsWith("http://"))
					? `\n    <link rel="http://opds-spec.org/image" href="${escapeXml(item.cover)}" />\n    <link rel="http://opds-spec.org/image/thumbnail" href="${escapeXml(item.cover)}" />`
					: "";
			const categoriesXml = (item.tags ?? [])
				.map((tag) => `\n    <category term="${escapeXml(tag)}" label="${escapeXml(tag)}" />`)
				.join("");

			return `  <entry>
    <title>${escapeXml(itemTitle)}</title>
    <id>urn:raindrop:item:${item._id}</id>
    <updated>${escapeXml(itemUpdated)}</updated>
    <author>
      <name>${escapeXml(author)}</name>
    </author>${categoriesXml}
    <summary type="text">${escapeXml(summary)}</summary>${coverXml}
    <link rel="http://opds-spec.org/acquisition" href="${escapeXml(epubHref)}" type="application/epub+zip" title="EPUB (with cover)" />
    <link rel="http://opds-spec.org/acquisition" href="${escapeXml(articleHref)}" type="text/html" title="HTML Article" />
    <link rel="alternate" href="${escapeXml(item.link)}" type="text/html" />
  </entry>`;
		})
		.join("\n");

	const extraLinks = paginationLinks.length > 0 ? `\n${paginationLinks.join("\n")}` : "";

	return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>${escapeXml(opts.id)}</id>
  <title>${escapeXml(opts.title)}</title>
  <updated>${escapeXml(updated)}</updated>
  <author>
    <name>Raindrop.io OPDS</name>
  </author>
  <link rel="self" href="${escapeXml(opts.selfHref)}" type="${ACQ_LINK_TYPE}" />
  <link rel="start" href="${escapeXml(`${opts.origin}/opds`)}" type="${NAV_LINK_TYPE}" title="Home" />
  <link rel="up" href="${escapeXml(`${opts.origin}/opds`)}" type="${NAV_LINK_TYPE}" title="Catalog Root" />
  <link rel="search" href="${escapeXml(searchHref)}" type="application/atom+xml" title="Search Bookmarks" />${extraLinks}
${entriesXml}
</feed>
`;
}
