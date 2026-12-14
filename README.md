# Raindrop.io → KOReader OPDS Server (Cloudflare Worker)

A lightweight, self-hosted **OPDS 1.2 Catalog & Offline HTML Reader** running on **Cloudflare Workers**. It turns any **free-tier Raindrop.io** account into a browsable, searchable, auto-syncable e-ink library for **KOReader** — without needing Raindrop Pro's Permanent Copy, IFTTT, or external scraping servers.

---

## Why This Architecture?

Raindrop.io's free tier does not include Permanent Copies (cached article text) or outgoing webhooks. Instead of polling Raindrop from a cron server and pushing EPUBs over email/Calibre, this Worker **flips the flow to pull-on-demand** using KOReader's built-in OPDS client:

1. **Zero-infra, free-tier friendly**: Runs on a single Cloudflare Worker + Workers KV.
2. **EPUB with Covers + HTML**: Serves valid **EPUB 3** files (`/article/:id.epub`, built with `fflate`) as the primary acquisition format so KOReader's **Cover Browser** displays article covers, while keeping standalone `.html` (`/article/:id.html`) available as a second option.
3. **Edge-extracted & cached**: Articles are fetched, stripped of navbars/ads/scripts with `linkedom` + `@mozilla/readability`, paired with their OpenGraph/Raindrop hero cover image (or an auto-generated e-ink SVG title card cover), optionally embedded with offline Base64 images, and cached in Cloudflare KV for 30 days.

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
    RD-->>CW: Bookmarks + metadata
    CW-->>KO: OPDS 1.2 Acquisition Feed (<link href="/article/:id.html" type="text/html">)

    KO->>CW: GET /article/:id.html (HTTP Basic Auth)
    CW->>KV: getWithMetadata("article:v1:<id>:img=1")
    alt KV Cache Hit
        KV-->>CW: Cached HTML5 + encoded title
        CW-->>KO: 200 OK (X-Cache: HIT)
    else KV Cache Miss
        CW->>RD: GET /raindrop/:id
        RD-->>CW: Target URL, tags, excerpt, notes
        CW->>WEB: Fetch target URL (15s timeout, 8 MB stream cap)
        WEB-->>CW: Raw HTML bytes
        CW->>CW: Charset sniff → linkedom → URL rewrite → Readability → Base64 images
        CW->>KV: ctx.waitUntil(put(..., ttl=30d))
        opt AUTO_TAG_ON_DOWNLOAD configured
            CW->>RD: ctx.waitUntil(PUT /raindrop/:id)
        end
        CW-->>KO: 200 OK (X-Cache: MISS, Content-Disposition: attachment)
    end
```

---

## How It Works Under the Hood

### 1. OPDS 1.2 + KOReader Client Internals (`src/opds.ts`, `src/index.ts`)

KOReader's built-in OPDS plugin (`plugins/opds.koplugin/opdsbrowser.lua`) parses Atom XML (`http://www.w3.org/2005/Atom`) using `expat`. Several subtle implementation details make the integration seamless:

- **Navigation vs. Acquisition Feeds**:
  - `/opds` returns a **navigation feed** (`application/atom+xml;profile=opds-catalog;kind=navigation`) listing:
    - `📄 Articles Only` (`/opds/articles` → queries `search=type:article`)
    - `📚 All Bookmarks` (`/opds/collection/0`)
    - `📥 Unsorted` (`/opds/collection/-1`)
    - `🏷️ Browse by Tag` (`/opds/tags`)
    - All Raindrop collections & nested sub-collections (with reading folders like `Articles` and `Read Later` prioritized at the top).
  - `/opds/collection/:id`, `/opds/tag/:tag`, `/opds/articles`, and `/opds/search` return **acquisition feeds** (`kind=acquisition`).
- **Why `/article/:id.html` ends in `.html`**:
  In KOReader's `DocumentRegistry` (`credocument.lua`), `text/html` is registered first to `.htm` and then `.html`. `OPDSBrowser.getFiletype(link)` inspects the URL path suffix *before* falling back to `mimeToExt(link.type)`. Ending the acquisition `href` in `.html` ensures KOReader saves files as `<Author> - <Title>.html` rather than `.htm`.
- **Strict XML 1.0 Sanitization**:
  Saved web page titles frequently contain unescaped `&`, `<`, `>`, quotes, or stray ASCII control characters (`0x00–0x1F`) that crash `expat`. `escapeXml()` strips invalid XML 1.0 control bytes and escapes all 5 XML entities before building any feed.
- **Native Search & Pagination**:
  Every feed advertises `<link rel="search" href=".../opds/search?q={searchTerms}" type="application/atom+xml" />` and `<link rel="next" ... />`, which KOReader maps directly to its catalog search bar and automatic page scrolling.

### 2. Readability Extraction Pipeline (`src/extractor.ts`)

Running Mozilla's Readability inside Cloudflare's V8 isolate runtime (`workerd`) requires avoiding Node-only DOM implementations like `jsdom`:

1. **Bounded Streaming Fetch**:
   Fetches the bookmark's target URL with browser-like headers, redirect following, a 15-second `AbortSignal.timeout`, and a streaming byte counter capped at **8 MB** (`readBoundedBytes`) so oversized pages cannot exceed the Worker's 128 MB memory limit.
2. **Charset Sniffing**:
   Inspects both the HTTP `Content-Type` header and the first 1,024 bytes for `<meta charset="...">` before decoding with `TextDecoder` (fixing non-UTF-8 legacy blogs such as ISO-8859-1 / Windows-1252).
3. **DOM Parsing & Pre-Readability Normalization**:
   Parses HTML using `linkedom` (`parseHTML`). Before running Readability:
   - Promotes lazy-loaded image attributes (`data-src`, `data-original`, `data-lazy-src`) to `src`.
   - Resolves relative `<img src>` and `<a href>` URLs against the final redirected `response.url`.
   - Strips `<script>`, `<style>`, `<noscript>`, `<iframe>`, `<form>`, `<button>`, and `<dialog>` nodes.
4. **Content Extraction**:
   Runs `new Readability(document).parse()`.
5. **Optional Offline Image Inlining (`INLINE_IMAGES=true`)**:
   Concurrently fetches up to **8 images** per article (max **400 KB** per image, **2.5 MB** total budget, 4s timeout each) and embeds them as `data:image/...;base64,...` URIs so illustrations render offline on an e-reader with Wi-Fi off. Pass `?images=0` on any `/article/:id.html` URL to skip inlining on demand.
6. **E-Ink Semantic HTML5 Wrapper**:
   Wraps the extracted body in minimal HTML5 with `<meta charset="utf-8">`, an article header (title, author/byline, domain, saved date, tags, source link), and neutral CSS (no hardcoded font families, text colors, or background colors) so KOReader's font, margin, line-height, and dark-mode settings work natively.
7. **Graceful Fallback**:
   If a site blocks scraping (`403`/`5xx`), serves a non-HTML file (e.g., PDF), or relies entirely on client-side JS, the Worker generates a readable fallback `.html` card containing the Raindrop title, personal notes, excerpt, and link (and avoids caching transient `5xx` / `429` failures).

### 3. Cloudflare KV Caching & Background Tasks (`src/index.ts`)

- **Cache Key**: `article:v1:<raindropId>:img=<1|0>` with a configurable TTL (`CACHE_TTL_SECONDS`, default 30 days).
- **Non-blocking Writes**: Both KV `put()` and optional `AUTO_TAG_ON_DOWNLOAD` (`PUT /raindrop/:id`) run inside `ctx.waitUntil(...)` so KOReader receives the article immediately without waiting for cache persistence or Raindrop writes.
- **Safe Header Encoding**: KV metadata stores `encodeURIComponent(title)` (pure ASCII) to construct RFC 5987 `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...` headers on cache hits without non-ASCII header warnings.
- **Force Refresh**: Append `?refresh=1` to any `/article/:id.html` URL to bypass KV and re-scrape.

### 4. Security (`src/auth.ts`)

- Every route except `/health` requires **HTTP Basic Auth** (natively supported by KOReader's OPDS client).
- Both username and password are hashed with `SHA-256` and compared via `crypto.subtle.timingSafeEqual()`, preventing length and timing side-channel leaks.
- `RAINDROP_TOKEN`, `OPDS_AUTH_USER`, and `OPDS_AUTH_PASS` are stored as encrypted Cloudflare Worker Secrets, never in source or config.

### 5. Automatic Article Syncing in KOReader

KOReader's OPDS plugin includes a built-in **Sync** feature (`fillPendingSyncs` in `opdsbrowser.lua`) that tracks the last downloaded entry and fetches only new items. Because `fillPendingSyncs` expects an **acquisition feed** at the catalog's root URL (rather than a multi-folder navigation menu), you can add a second OPDS catalog in KOReader specifically for syncing:

- **Sync URL options**:
  - `https://<your-domain>/opds/articles` — all `type:article` bookmarks
  - `https://<your-domain>/opds/collection/<id>` — a specific folder (e.g., *Read Later* or *Articles*)
  - `https://<your-domain>/opds/tag/<tag>` — a specific tag (e.g., `#kindle`)
- Long-press the sync catalog → **Set sync folder** → **Catalog settings** → enable **Sync**.
- Trigger manually via **Sync**, or bind **Sync all OPDS catalogs** to a KOReader gesture, QuickMenu item, or Wi-Fi connection Profile.

---

## Project Structure

```text
raindrop-opds-worker/
├── cloudflare.config.ts   # Typed cf 1.0 Worker config, KV binding, observability
├── vite.config.ts         # @cloudflare/vite-plugin + Vite+ config
├── vitest.config.ts       # @cloudflare/vitest-plugin (workerd test runner)
├── .dev.vars.example      # Template for local secrets
├── src/
│   ├── index.ts           # Router, KV cache orchestration, ctx.waitUntil
│   ├── auth.ts            # Constant-time HTTP Basic Auth middleware
│   ├── raindrop.ts        # Raindrop.io REST API v1 client
│   ├── opds.ts            # OPDS 1.2 Atom XML builder + XML sanitizer
│   └── extractor.ts       # linkedom + @mozilla/readability + Base64 image inliner
└── test/
    └── index.test.ts      # Vitest tests running inside workerd
```

---

## Local Development & Deployment

### Prerequisites
- Node.js 22+
- A [Raindrop.io](https://app.raindrop.io/settings/integrations) personal **Test Token**
- A Cloudflare account

### 1. Install & Configure Local Secrets
```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your RAINDROP_TOKEN, OPDS_AUTH_USER, and OPDS_AUTH_PASS
```

### 2. Run Tests & Type-Check
```bash
npm run typecheck
npm test
```

### 3. Run Locally (`cf dev`)
```bash
npm run dev
# Test with curl:
curl -u "$OPDS_AUTH_USER:$OPDS_AUTH_PASS" http://localhost:8787/opds
curl -u "$OPDS_AUTH_USER:$OPDS_AUTH_PASS" http://localhost:8787/article/<raindrop-id>.html
```

### 4. Deploy to Cloudflare
1. Create a KV namespace (`cf kv namespaces create raindrop-opds-cache`) and put its ID in `cloudflare.config.ts`.
2. Update `domains` in `cloudflare.config.ts` to your own domain (or remove `domains` to use `*.workers.dev`).
3. Deploy and upload secrets:
   ```bash
   npm run build
   npx cf deploy --secrets-file .dev.vars
   ```

---

## Endpoints Reference

| Endpoint | Type | Description |
| --- | --- | --- |
| `GET /health` | JSON (public) | Lightweight health check |
| `GET /opds` | OPDS Navigation | Root menu (Articles Only, All, Unsorted, Tags, Collections) |
| `GET /opds/articles` | OPDS Acquisition | All bookmarks with `type:article` |
| `GET /opds/collections` | OPDS Navigation | All collections & nested sub-collections |
| `GET /opds/collection/:id` | OPDS Acquisition | Bookmarks in collection (`0` = All, `-1` = Unsorted) |
| `GET /opds/tags` | OPDS Navigation | All tags sorted by count |
| `GET /opds/tag/:tag` | OPDS Acquisition | Bookmarks matching `#tag` |
| `GET /opds/search?q=...` | OPDS Acquisition | Full-text Raindrop search |
| `GET /article/:id.epub` | `application/epub+zip` | Extracted EPUB with embedded hero/SVG cover (`?refresh=1`, `?images=0`) |
| `GET /article/:id.html` | `text/html` | Extracted offline HTML5 (`?refresh=1` bypasses KV, `?images=0` skips Base64 images) |
