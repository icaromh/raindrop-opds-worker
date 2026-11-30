const RAINDROP_API_BASE = "https://api.raindrop.io/rest/v1";

export interface RaindropItem {
	_id: number;
	title: string;
	excerpt?: string;
	note?: string;
	type?: string;
	link: string;
	domain?: string;
	created?: string;
	lastUpdate?: string;
	tags?: string[];
	cover?: string;
	collectionId?: number;
}

export interface RaindropCollectionRaw {
	_id: number;
	title: string;
	count: number;
	parent?: { $id: number } | null;
	sort?: number;
}

export interface RaindropCollection {
	id: number;
	title: string;
	fullTitle: string;
	count: number;
}

export interface RaindropTag {
	_id: string;
	count: number;
}

export interface ListRaindropsOptions {
	collectionId?: number;
	page?: number;
	perPage?: number;
	search?: string;
}

export interface ListRaindropsResult {
	items: RaindropItem[];
	count: number;
}

export class RaindropApiError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "RaindropApiError";
		this.status = status;
	}
}

export class RaindropClient {
	private readonly token: string;
	private readonly fetchImpl: typeof fetch;

	constructor(token: string, fetchImpl?: typeof fetch) {
		this.token = token;
		this.fetchImpl = fetchImpl
			? (input, init) => fetchImpl(input, init)
			: (input, init) => globalThis.fetch(input, init);
	}

	private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
		const doFetch = this.fetchImpl;
		const response = await doFetch(`${RAINDROP_API_BASE}${path}`, {
			...init,
			headers: {
				Authorization: `Bearer ${this.token}`,
				Accept: "application/json",
				...(init?.body ? { "Content-Type": "application/json" } : {}),
				...(init?.headers ?? {}),
			},
			signal: init?.signal ?? AbortSignal.timeout(12_000),
		});

		if (!response.ok) {
			throw new RaindropApiError(
				`Raindrop API ${init?.method ?? "GET"} ${path} failed with HTTP ${response.status}`,
				response.status,
			);
		}

		return (await response.json()) as T;
	}

	async listCollections(): Promise<RaindropCollection[]> {
		const [rootRes, childRes] = await Promise.all([
			this.requestJson<{ items?: RaindropCollectionRaw[] }>("/collections"),
			this.requestJson<{ items?: RaindropCollectionRaw[] }>("/collections/childrens").catch(() => ({
				items: [] as RaindropCollectionRaw[],
			})),
		]);

		const all = [...(rootRes.items ?? []), ...(childRes.items ?? [])];
		const byId = new Map<number, RaindropCollectionRaw>();
		for (const col of all) {
			byId.set(col._id, col);
		}

		const buildFullTitle = (col: RaindropCollectionRaw, seen = new Set<number>()): string => {
			if (seen.has(col._id)) return col.title;
			seen.add(col._id);
			const parentId = col.parent?.$id;
			if (parentId && byId.has(parentId)) {
				return `${buildFullTitle(byId.get(parentId)!, seen)} / ${col.title}`;
			}
			return col.title;
		};

		const collections = Array.from(byId.values()).map((col) => ({
			id: col._id,
			title: col.title,
			fullTitle: buildFullTitle(col),
			count: col.count ?? 0,
		}));

		// Prioritize reading-oriented collections at the top, then alphabetical
		const priorityNames = new Set(["read later", "to read", "articles", "reading", "koreader", "kindle"]);
		collections.sort((a, b) => {
			const aPrio = priorityNames.has(a.title.trim().toLowerCase()) ? 0 : 1;
			const bPrio = priorityNames.has(b.title.trim().toLowerCase()) ? 0 : 1;
			if (aPrio !== bPrio) return aPrio - bPrio;
			return a.fullTitle.localeCompare(b.fullTitle, undefined, { sensitivity: "base" });
		});

		return collections;
	}

	async getCollection(collectionId: number): Promise<{ title: string; count?: number }> {
		if (collectionId === 0) return { title: "All Bookmarks" };
		if (collectionId === -1) return { title: "Unsorted" };
		if (collectionId === -99) return { title: "Trash" };
		const res = await this.requestJson<{ item?: RaindropCollectionRaw }>(`/collection/${collectionId}`);
		return {
			title: res.item?.title ?? `Collection ${collectionId}`,
			count: res.item?.count,
		};
	}

	async listTags(): Promise<RaindropTag[]> {
		const res = await this.requestJson<{ items?: RaindropTag[] }>("/tags");
		const tags = (res.items ?? []).filter((t) => Boolean(t._id));
		tags.sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a._id.localeCompare(b._id));
		return tags;
	}

	async listRaindrops(options: ListRaindropsOptions = {}): Promise<ListRaindropsResult> {
		const collectionId = options.collectionId ?? 0;
		const page = Math.max(0, options.page ?? 0);
		const perPage = Math.min(50, Math.max(1, options.perPage ?? 50));

		const params = new URLSearchParams({
			page: String(page),
			perpage: String(perPage),
			sort: "-created",
		});
		if (options.search?.trim()) {
			params.set("search", options.search.trim());
		}

		const res = await this.requestJson<{ items?: RaindropItem[]; count?: number }>(
			`/raindrops/${collectionId}?${params.toString()}`,
		);

		return {
			items: res.items ?? [],
			count: res.count ?? 0,
		};
	}

	async getRaindrop(id: number): Promise<RaindropItem> {
		const res = await this.requestJson<{ item?: RaindropItem }>(`/raindrop/${id}`);
		if (!res.item) {
			throw new RaindropApiError(`Bookmark ${id} not found`, 404);
		}
		return res.item;
	}

	async appendTag(id: number, existingTags: string[] | undefined, newTag: string): Promise<void> {
		const trimmed = newTag.trim();
		if (!trimmed) return;
		const current = existingTags ?? [];
		if (current.includes(trimmed)) return;
		await this.requestJson(`/raindrop/${id}`, {
			method: "PUT",
			body: JSON.stringify({ tags: [...current, trimmed] }),
		});
	}
}
