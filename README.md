# Raindrop.io → KOReader OPDS Server (Cloudflare Worker)

A lightweight, self-hosted **OPDS 1.2 Catalog & Offline EPUB / HTML Reader** running on **Cloudflare Workers**. It turns any **free-tier Raindrop.io** account into a browsable, searchable, auto-syncable e-ink library for **KOReader** — without needing Raindrop Pro's Permanent Copy, IFTTT, or external scraping servers.

---

## Why This Architecture?

Raindrop.io's free tier does not include Permanent Copies (cached article text) or outgoing webhooks. Instead of polling Raindrop from a cron server and pushing EPUBs over email/Calibre, this Worker **flips the flow to pull-on-demand** using KOReader's built-in OPDS client:

1. **Zero-infra, free-tier friendly**: Runs on a single Cloudflare Worker + Workers KV.
2. **EPUB 3 with Covers & Metadata + HTML**: Serves valid **EPUB 3** files (`/article/:id.epub`, built in-memory with `fflate`) as the primary acquisition format — complete with embedded covers (for KOReader's **Cover Browser**) and `dc:description` metadata (article summary + Raindrop personal notes) — while keeping standalone `.html` (`/article/:id.html`) available as a second option.
3. **Edge-extracted & cached**: Articles are fetched, stripped of navbars/ads/scripts with `linkedom` + `@mozilla/readability`, paired with their Raindrop cover image (or an auto-generated e-ink SVG title card cover), embedded with offline images (as EPUB manifest resources under `OEBPS/images/` for `.epub`, or Base64 `data:` URIs for `.html`), and cached in Cloudflare KV (30 days by default).

---

## Architecture & Request Flow

```mermaid
sequenceDiagram
    participant KO as KOReader (OPDS Client)
    participant CW as Cloudflare Worker
    participant KV as Cloudflare KV (ARTICLE_CACHE)
    participant RD as Raindrop.io REST API v1
    participant WEB as Original Article Site

    KO->>CW: GET /opds (HTTP Basic Auth)
    CW->>CW: SHA-256 + timingSafeEqual()
    CW->>RD: GET /collections & /collections/childrens
    RD-->>CW: Folders & item counts
    CW-->>KO: OPDS 1.2 Navigation Feed (Atom XML)

    KO->>CW: GET /opds/collection/:id (or /opds/articles)
    CW->>RD: GET /raindrops/:id?perpage=50&page=0&sort=-created
    RD-->>CW: Bookmarks + metadata + cover URLs
    CW-->>KO: OPDS 1.2 Acquisition Feed (.epub primary + .html + cover links)

    KO->>CW: GET /article/:id.epub (or .html) (HTTP Basic Auth)
    CW->>KV: getWithMetadata("article:v1:<format>:<id>:img=<1|0>")
    alt KV Cache Hit
        KV-->>CW: Cached EPUB binary or HTML5 + encoded title
        CW-->>KO: 200 OK (X-Cache: HIT)
    else KV Cache Miss
        CW->>RD: GET /raindrop/:id
        RD-->>CW: Target URL, cover, tags, excerpt, notes
        CW->>WEB: Fetch target URL (15s timeout, 8 MB stream cap)
        WEB-->>CW: Raw HTML bytes
        CW->>CW: Charset sniff → linkedom → URL/picture/noscript rewrite → Readability → Offline images
        opt .epub requested
            CW->>CW: Fetch Raindrop cover (or SVG fallback) → OEBPS/images/* + XHTML5 + OPF (dc:description) → fflate ZIP
        end
        CW->>KV: ctx.waitUntil(put(..., ttl=CACHE_TTL_SECONDS))
        opt AUTO_TAG_ON_DOWNLOAD configured
            CW->>RD: ctx.waitUntil(PUT /raindrop/:id)
        end
        CW-->>KO: 200 OK (X-Cache: MISS, Content-Disposition: attachment)
    end
```

---

## How It Works Under the Hood

### 1. OPDS 1.2 + KOReader Client Internals (`src/opds.ts`, `src/index.ts`)

KOReader's built-in OPDS plugin (`plugins/opds.koplugin/opdsbrowser.lua`) parses Atom XML (`http://www.w3.org/2005/Atom`) using `expat`. Several implementation details make the integration seamless:

- **Navigation vs. Acquisition Feeds**:
  - `/opds` returns a **navigation feed** (`application/atom+xml;profile=opds-catalog;kind=navigation`) listing:
    - `📄 Articles Only` (`/opds/articles` → queries `search=type:article`)
    - `📚 All Bookmarks` (`/opds/collection/0`)
    - `📥 Unsorted` (`/opds/collection/-1`)
    - `🏷️ Browse by Tag` (`/opds/tags`)
    - All Raindrop collections & nested sub-collections (with reading folders like `Read Later`, `To Read`, `Articles`, `Reading`, `KOReader`, and `Kindle` prioritized at the top, followed by alphabetical order).
  - `/opds/collection/:id`, `/opds/tag/:tag`, `/opds/articles`, and `/opds/search` return **acquisition feeds** (`kind=acquisition`), sorted newest-first (`sort=-created`).
- **Dual Acquisition Links, Covers & Summaries**:
  - Each acquisition entry advertises `/article/:id.epub` (`application/epub+zip`, titled `"EPUB (with cover)"`) as the primary download link and `/article/:id.html` (`text/html`, titled `"HTML Article"`) as a secondary format, alongside an `alternate` link to the original URL.
  - When a Raindrop item has an HTTP(S) `cover`, the entry includes `http://opds-spec.org/image` and `http://opds-spec.org/image/thumbnail` links so KOReader can preview thumbnails while browsing the catalog.
  - Tags are emitted as Atom `<category>` elements, and `<summary type="text">` surfaces item type, domain, saved date, tags, personal note, excerpt, and original URL.
- **Why `/article/:id.html` ends in `.html`**:
  In KOReader's `DocumentRegistry` (`credocument.lua`), `text/html` is registered first to `.htm` and then `.html`. `OPDSBrowser.getFiletype(link)` inspects the URL path suffix _before_ falling back to `mimeToExt(link.type)`. Ending the acquisition `href` in `.html` (and `.epub`) ensures KOReader saves files with the expected extension.
- **Strict XML 1.0 Sanitization**:
  Saved web page titles frequently contain unescaped `&`, `<`, `>`, quotes, or stray ASCII control characters (`0x00–0x1F`) that crash `expat`. `escapeXml()` strips invalid XML 1.0 control bytes and escapes all 5 XML entities before building any feed or EPUB XML document.
- **Native Search & Pagination**:
  Every feed advertises `<link rel="search" href=".../opds/search?q={searchTerms}" type="application/atom+xml" />`, and acquisition feeds paginate in 50-item pages with `<link rel="next" ... />` and `<link rel="previous" ... />`, which KOReader maps directly to its catalog search bar and page scrolling.

### 2. Readability Extraction Pipeline (`src/extractor.ts`)

Running Mozilla's Readability inside Cloudflare's V8 isolate runtime (`workerd`) avoids Node-only DOM implementations like `jsdom`:

1. **Bounded Streaming Fetch**:
   Fetches the bookmark's target URL with browser-like headers, redirect following, a 15-second `AbortSignal.timeout`, and a streaming byte counter capped at **8 MB** (`readBoundedBytes`) so oversized pages cannot exceed the Worker's 128 MB memory limit.
2. **Charset Sniffing**:
   Inspects both the HTTP `Content-Type` header and the first 1,024 bytes for `<meta charset="...">` before decoding with `TextDecoder` (fixing non-UTF-8 legacy blogs such as ISO-8859-1 / Windows-1252).
3. **DOM Parsing & Pre-Readability Normalization**:
   Parses HTML using `linkedom` (`parseHTML`). Before running Readability:
   - Unwraps `<noscript>` image fallbacks (deduplicating against adjacent lazy placeholders and ignoring 1×1 tracking pixels) and unwraps `<picture>` elements (dropping external `<source>` tags after promoting a non-AVIF fallback if needed).
   - Promotes lazy-loaded image attributes (`data-src`, `data-original`, `data-lazy-src`, `data-lazy`, `data-orig-file`, `data-large-file`, `data-srcset`, and `srcset` fallbacks) over empty or any `data:` placeholder `src` (`svg`, `gif`, `png`, `webp`), then strips `srcset` / `sizes` / `loading`.
   - Resolves relative `<img src>` and `<a href>` URLs against the final redirected `response.url`.
   - Strips `<script>`, `<style>`, `<noscript>`, `<iframe>`, `<form>`, `<button>`, and `<dialog>` nodes.
4. **Content Extraction**:
   Runs `new Readability(document).parse()` and captures the article's title, byline, excerpt, language, and cleaned body HTML.
5. **Optional Offline Image Embedding (`INLINE_IMAGES=true`)**:
   Deduplicates image URLs in document order and fetches up to **25 unique images** per article (max **1.5 MB** per image, **6 MB** total raw byte budget, **8s** timeout each, bounded concurrency) with `Referer` set to the article URL and a non-AVIF `Accept` header (`image/jpeg,image/png,image/webp,image/gif,image/svg+xml`) plus magic-byte sniffing fallback for generic `Content-Type` headers.
   - For **`.epub`**, images are packaged as real EPUB 3 manifest resources (`OEBPS/images/img-N.<ext>`, stored uncompressed in the ZIP for raster formats) referenced via relative paths in `OEBPS/article.xhtml`.
   - For **`.html`**, images are inlined as `data:image/...;base64,...` URIs.
   - Skipped/failed images are logged via structured `console.warn`. Transient image failures (`429`, `5xx`, timeouts, network errors) set `cacheable: false` so degraded articles are not cached in KV for 30 days. Pass `?images=0` (or `?images=false`) on any `/article/:id.epub` or `/article/:id.html` URL to skip embedding on demand.
6. **E-Ink Semantic HTML5 Wrapper**:
   Wraps the extracted body in minimal HTML5 with `<meta charset="utf-8">`, an article header (title, author/byline, domain, saved date, tags, source link), and neutral CSS (no hardcoded font families, text colors, or background colors) so KOReader's font, margin, line-height, and dark-mode settings work natively.
7. **Graceful Fallback**:
   If a site blocks scraping (`403`/`5xx`), serves a non-HTML file (e.g., PDF), or relies entirely on client-side JS (< 40 characters of extracted text), the Worker generates a readable fallback body containing the Raindrop title, personal note, excerpt, and reason (usable in both `.epub` and `.html`). Non-transient `4xx` (excluding `429`) and non-HTML fallbacks are cached, while transient `5xx`, `429`, network errors, empty JS-only responses, and articles with transient image fetch failures are not cached.

### 3. EPUB 3 Packaging, Cover Art & Metadata (`src/epub.ts`)

When `/article/:id.epub` is requested, the extracted article is packaged into a valid EPUB 3 container in memory using `fflate`:

- **Standards-Compliant Archive Structure**:
  Packages an uncompressed (`level: 0`) `mimetype` (`application/epub+zip`), `META-INF/container.xml`, `OEBPS/content.opf`, `OEBPS/toc.ncx` (for broad KOReader/e-reader navigation support), `OEBPS/style.css`, `OEBPS/cover.xhtml`, the embedded cover asset, `OEBPS/article.xhtml`, and article body image assets under `OEBPS/images/img-N.<ext>` (stored uncompressed for raster formats, deflate-compressed for SVG) declared in `<manifest>`.
- **Raindrop Cover Image with E-Ink SVG Fallback**:
  - If the bookmark has an HTTP(S) `cover` URL, the Worker fetches it (5s timeout, **2 MB** cap) and detects the format from magic bytes or `Content-Type` (`JPEG`, `PNG`, `GIF`, `WebP`, or `SVG`).
  - If no cover URL is present or fetching/detection fails, `generateFallbackCoverSvg()` builds a high-contrast 600×800 e-ink SVG title card (`cover.svg`, rendered natively by KOReader's `crengine`) displaying the uppercase domain banner, word-wrapped title, author/byline, saved date, and up to 4 tags.
  - The cover is declared with both EPUB 3 (`properties="cover-image"`) and EPUB 2 (`<meta name="cover" content="cover-image" />` plus `<guide>` reference) so KOReader's **Cover Browser** reliably extracts thumbnails.
- **Rich OPF Metadata (`dc:description`, Tags & Provenance)**:
  - Populates `dc:identifier`, `dc:title`, `dc:creator`, `dc:language`, `dc:date`, `dc:source` (final article URL), `dcterms:modified`, and one `<dc:subject>` per Raindrop tag.
  - Populates `<dc:description>` by combining your Raindrop personal `note` (prefixed with `Note: `) and the article summary (Raindrop `excerpt`, falling back to Readability's extracted `excerpt`), so KOReader's book info dialog shows your notes and summary alongside the cover.
- **Strict XHTML5 Serialization & Inline SVG Support**:
  `htmlFragmentToXhtml()` re-parses the extracted HTML fragment with `linkedom` and serializes well-formed XHTML5 — self-closing void tags (`<br />`, `<img />`, etc.), promoting any remaining Base64 image `data:` URIs into `OEBPS/images/`, preserving case-sensitive inline `<svg>` element and attribute names (such as `viewBox`, `preserveAspectRatio`, `linearGradient`, `clipPath`, plus `xmlns="http://www.w3.org/2000/svg"`), XML-escaping text and attribute values, and stripping unsafe elements (`script`, `style`, `noscript`, `iframe`), invalid XML attribute names, and `on*` event handlers.

### 4. Cloudflare KV Caching & Background Tasks (`src/index.ts`)

- **Cache Key**: `article:v1:<format>:<raindropId>:img=<1|0>` (where `<format>` is `epub` or `html`), stored as binary `ArrayBuffer` for EPUB and `text` for HTML, with a configurable TTL (`CACHE_TTL_SECONDS`, default `2592000` / 30 days, minimum `60`).
- **Non-blocking Writes**: Both KV `put()` and optional `AUTO_TAG_ON_DOWNLOAD` (`PUT /raindrop/:id`) run inside `ctx.waitUntil(...)` so KOReader receives the file immediately without waiting for cache persistence or Raindrop writes.
- **Safe Header Encoding**: KV metadata stores `encodeURIComponent(title)` (pure ASCII) to construct RFC 5987 `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...` headers on cache hits for both `.epub` and `.html` without non-ASCII header warnings.
- **Per-Request Overrides**: Append `?refresh=1` to bypass KV and re-scrape/re-package, or `?images=0` / `?images=false` (or `?images=1`) to override `INLINE_IMAGES` on any `/article/:id.epub` or `/article/:id.html` URL.

### 5. Security (`src/auth.ts`)

- Every route except `/health` requires **HTTP Basic Auth** (natively supported by KOReader's OPDS client).
- Both username and password are hashed with `SHA-256` and compared via `crypto.subtle.timingSafeEqual()`, preventing length and timing side-channel leaks.
- Only `GET` and `HEAD` requests are permitted; other HTTP methods return `405 Method Not Allowed`.
- `RAINDROP_TOKEN`, `OPDS_AUTH_USER`, and `OPDS_AUTH_PASS` are stored as encrypted Cloudflare Worker Secrets, never in source or config.

### 6. Automatic Article Syncing in KOReader

KOReader's OPDS plugin includes a built-in **Sync** feature (`fillPendingSyncs` in `opdsbrowser.lua`) that tracks the last downloaded entry and fetches only new items (downloading the primary `.epub` acquisition link with cover and metadata). Because `fillPendingSyncs` expects an **acquisition feed** at the catalog's root URL (rather than a multi-folder navigation menu), you can add a second OPDS catalog in KOReader specifically for syncing:

- **Sync URL options**:
  - `https://<your-domain>/opds/articles` — all `type:article` bookmarks
  - `https://<your-domain>/opds/collection/<id>` — a specific folder (e.g., _Read Later_ or _Articles_)
  - `https://<your-domain>/opds/tag/<tag>` — a specific tag (e.g., `#kindle`)
- Long-press the sync catalog → **Set sync folder** → **Catalog settings** → enable **Sync**.
- Trigger manually via **Sync**, or bind **Sync all OPDS catalogs** to a KOReader gesture, QuickMenu item, or Wi-Fi connection Profile.

---

## Configuration (Secrets, Environment Variables & Bindings)

Configured in `cloudflare.config.ts` (and `.dev.vars` locally; see `.dev.vars.example`):

| Name                   | Type                    | Default     | Description                                                                                                                                                    |
| ---------------------- | ----------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAINDROP_TOKEN`       | Secret (required)       | —           | Raindrop.io API Bearer token (Personal Test Token)                                                                                                             |
| `OPDS_AUTH_USER`       | Secret (required)       | —           | HTTP Basic Auth username for OPDS & article routes                                                                                                             |
| `OPDS_AUTH_PASS`       | Secret (required)       | —           | HTTP Basic Auth password for OPDS & article routes                                                                                                             |
| `ARTICLE_CACHE`        | KV Namespace (required) | —           | Workers KV binding for caching extracted EPUB/HTML payloads and titles                                                                                         |
| `INLINE_IMAGES`        | Text var                | `"true"`    | Set to `"true"` to embed article images (`OEBPS/images/*` in EPUB, Base64 `data:` URIs in HTML; `"false"` keeps external URLs; overridable via `?images=0\|1`) |
| `CACHE_TTL_SECONDS`    | Text var                | `"2592000"` | KV cache expiration in seconds (30 days default; values `< 60` fall back to `2592000`)                                                                         |
| `AUTO_TAG_ON_DOWNLOAD` | Text var                | `""`        | Optional Raindrop tag appended via `PUT /raindrop/:id` on cache-miss downloads (leave empty to disable)                                                        |

---

## Project Structure

```text
raindrop-opds-worker/
├── cloudflare.config.ts   # Typed cf 1.0 Worker config, KV binding, vars, observability
├── vite.config.ts         # @cloudflare/vite-plugin + Vite+ config
├── vitest.config.ts       # @cloudflare/vitest-plugin (workerd test runner)
├── .dev.vars.example      # Template for local secrets
├── src/
│   ├── index.ts           # Router, KV cache orchestration, ctx.waitUntil
│   ├── auth.ts            # Constant-time HTTP Basic Auth middleware
│   ├── raindrop.ts        # Raindrop.io REST API v1 client
│   ├── opds.ts            # OPDS 1.2 Atom XML builder + XML sanitizer
│   ├── extractor.ts       # linkedom + @mozilla/readability + Base64 image inliner
│   └── epub.ts            # EPUB 3 builder (fflate), cover fetcher + e-ink SVG fallback, XHTML5 serializer
└── test/
    └── index.test.ts      # Vitest tests running inside workerd
```

---

## Local Development & Deployment

### Prerequisites

- Node.js 22+ (`^22.23.0 || ^24.22.0 || ^26.12.0`)
- A [Raindrop.io](https://app.raindrop.io/settings/integrations) personal **Test Token**
- A Cloudflare account

### 1. Install & Configure Local Secrets

```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your RAINDROP_TOKEN, OPDS_AUTH_USER, and OPDS_AUTH_PASS
```

### 2. Run Checks, Type-Check & Tests

```bash
npm run check       # Generate Worker types + format, lint, and type-check (vp check)
npm run typecheck   # Generate Worker types + type-check only
npm test            # Run Vitest suite inside workerd
```

### 3. Run Locally (`cf dev`)

```bash
npm run dev
# Test with curl:
curl -u "$OPDS_AUTH_USER:$OPDS_AUTH_PASS" http://localhost:8787/opds
curl -u "$OPDS_AUTH_USER:$OPDS_AUTH_PASS" -o article.epub http://localhost:8787/article/<raindrop-id>.epub
curl -u "$OPDS_AUTH_USER:$OPDS_AUTH_PASS" http://localhost:8787/article/<raindrop-id>.html
```

### 4. Deploy to Cloudflare

1. Create a KV namespace (`npx cf kv namespaces create raindrop-opds-cache`) and set its ID on `ARTICLE_CACHE` in `cloudflare.config.ts`.
2. Update `accountId` and `domains` in `cloudflare.config.ts` for your Cloudflare account and custom domain (or remove `domains` to use `*.workers.dev`).
3. Build, deploy, and upload secrets:
   ```bash
   npm run build
   npx cf deploy --secrets-file .dev.vars
   ```

---

## Endpoints Reference

All endpoints accept `GET` and `HEAD` and require HTTP Basic Auth unless noted. Acquisition feeds return 50 items per page (`?page=0`, `?page=1`, …).

| Endpoint                   | Type                   | Description                                                                                                           |
| -------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /health`              | JSON (public)          | Lightweight health check (`{"status":"ok","service":"raindrop-opds"}`)                                                |
| `GET /`                    | `302` Redirect         | Redirects to `/opds`                                                                                                  |
| `GET /opds`                | OPDS Navigation        | Root menu (Articles Only, All, Unsorted, Tags, Collections)                                                           |
| `GET /opds/articles`       | OPDS Acquisition       | All bookmarks with `type:article`                                                                                     |
| `GET /opds/collections`    | OPDS Navigation        | All collections & nested sub-collections                                                                              |
| `GET /opds/collection/:id` | OPDS Acquisition       | Bookmarks in collection (`0` = All, `-1` = Unsorted, `-99` = Trash)                                                   |
| `GET /opds/tags`           | OPDS Navigation        | All tags sorted by count                                                                                              |
| `GET /opds/tag/:tag`       | OPDS Acquisition       | Bookmarks matching `#tag`                                                                                             |
| `GET /opds/search?q=...`   | OPDS Acquisition       | Full-text Raindrop search (also accepts `?query=...`)                                                                 |
| `GET /article/:id.epub`    | `application/epub+zip` | Extracted EPUB 3 with Raindrop cover or e-ink SVG fallback & `dc:description` metadata (`?refresh=1`, `?images=0\|1`) |
| `GET /article/:id.html`    | `text/html`            | Extracted offline HTML5 (`?refresh=1` bypasses KV, `?images=0\|1` toggles Base64 image inlining)                      |
