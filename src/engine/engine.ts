import {
  ColumnarMeta,
  decodeColumnarMeta,
  decodeInvertedIndex,
  decompressGzip,
  decompressJsonGz,
  unionSortedPostings,
} from './binary';
import {
  CharRhymeProfile,
  DataProvider,
  EndingCharStat,
  HydratedPoem,
  Manifest,
  MatchGranularity,
  RawPoemTuple,
  RhymeGroup,
  RhymeGroupRef,
  RhymeSystem,
  RhymeSystemId,
  RhymesData,
  SearchQuery,
  SearchResultSummary,
} from './types';

const ALL_SYSTEM_IDS: RhymeSystemId[] = ['pingshui', 'cilin', 'guangyun', 'xinyun'];

export function isCjkChar(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff)
  );
}

export class BrowserFetchProvider implements DataProvider {
  private baseUrl: string;
  private cacheName: string;

  constructor(baseUrl = './data', cacheName = 'shici-yunwei-data-v2') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.cacheName = cacheName;
  }

  private async fetchWithCache(url: string): Promise<Response> {
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(this.cacheName);
        const cached = await cache.match(url);
        if (cached && cached.ok) return cached;
        const resp = await fetch(url);
        if (resp.ok) {
          cache.put(url, resp.clone()).catch(() => {});
        }
        return resp;
      } catch {
        // Fallback when Cache API is unavailable (e.g. opaque origin / private mode)
      }
    }
    return fetch(url);
  }

  async fetchJson<T>(relativePath: string): Promise<T> {
    const url = `${this.baseUrl}/${relativePath}`;
    const resp = await this.fetchWithCache(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${url}: HTTP ${resp.status}`);
    }
    return (await resp.json()) as T;
  }

  async fetchBinary(relativePath: string): Promise<Uint8Array> {
    const url = `${this.baseUrl}/${relativePath}`;
    const resp = await this.fetchWithCache(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${url}: HTTP ${resp.status}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
}

export class YunweiEngine {
  private provider: DataProvider;
  private manifest!: Manifest;
  private rhymes!: RhymesData;
  private authors: string[] = [];
  private chars: string[] = [];
  private charToId = new Map<string, number>();
  private meta!: ColumnarMeta;

  private systemMap = new Map<RhymeSystemId, RhymeSystem>();
  private groupMap = new Map<string, RhymeGroup & { systemId: RhymeSystemId }>();
  private charToGroups = new Map<string, Record<RhymeSystemId, RhymeGroupRef[]>>();
  private polyphoneFlags!: Record<RhymeSystemId, Uint8Array>;

  private indices: Partial<Record<MatchGranularity, Int32Array[]>> = {};
  private loadingIndices: Partial<Record<MatchGranularity, Promise<Int32Array[]>>> = {};
  private scratchBitset!: Uint8Array;

  // LRU cache for decompressed poem blocks
  private blockCache = new Map<number, RawPoemTuple[]>();
  private inflightBlocks = new Map<number, Promise<RawPoemTuple[]>>();
  private maxCachedBlocks = 48;

  private initialized = false;

  constructor(provider: DataProvider) {
    this.provider = provider;
  }

  async init(onStage?: (msg: string) => void): Promise<Manifest> {
    if (this.initialized) return this.manifest;

    onStage?.('正在载入韵书与离线索引…');
    const [manifest, rhymesGz, authorsGz, charsGz, metaGz, endIdxGz] = await Promise.all([
      this.provider.fetchJson<Manifest>('manifest.json'),
      this.provider.fetchBinary('rhymes.json.gz'),
      this.provider.fetchBinary('authors.json.gz'),
      this.provider.fetchBinary('chars.json.gz'),
      this.provider.fetchBinary('meta.bin.gz'),
      this.provider.fetchBinary('end_index.bin.gz'),
    ]);

    onStage?.('正在解压并构建内存检索表…');
    const [rhymes, authors, chars, metaRaw, endIdxRaw] = await Promise.all([
      decompressJsonGz<RhymesData>(rhymesGz),
      decompressJsonGz<string[]>(authorsGz),
      decompressJsonGz<string[]>(charsGz),
      decompressGzip(metaGz),
      decompressGzip(endIdxGz),
    ]);

    this.manifest = manifest;
    this.rhymes = rhymes;
    this.authors = authors;
    this.chars = chars;
    for (let i = 0; i < chars.length; i++) {
      this.charToId.set(chars[i], i);
    }

    this.meta = decodeColumnarMeta(metaRaw);
    this.indices.end = decodeInvertedIndex(endIdxRaw);
    this.scratchBitset = new Uint8Array(this.meta.totalPoems);

    this.buildRhymeLookups();
    this.initialized = true;
    return this.manifest;
  }

  private buildRhymeLookups(): void {
    this.systemMap.clear();
    this.groupMap.clear();
    this.charToGroups.clear();

    for (const sys of this.rhymes.systems) {
      this.systemMap.set(sys.id, sys);
      for (const g of sys.groups) {
        this.groupMap.set(g.id, { ...g, systemId: sys.id });
        const ref: RhymeGroupRef = {
          systemId: sys.id,
          groupId: g.id,
          name: g.name,
          shortName: g.shortName,
          section: g.section,
          tone: g.tone,
          subtitle: g.subtitle,
        };
        for (const ch of g.chars) {
          let rec = this.charToGroups.get(ch);
          if (!rec) {
            rec = { pingshui: [], cilin: [], guangyun: [], xinyun: [] };
            this.charToGroups.set(ch, rec);
          }
          rec[sys.id].push(ref);
        }
      }
    }

    // Precompute O(1) polyphone/cross-rhyme flags per indexed charId
    this.polyphoneFlags = {
      pingshui: new Uint8Array(this.chars.length),
      cilin: new Uint8Array(this.chars.length),
      guangyun: new Uint8Array(this.chars.length),
      xinyun: new Uint8Array(this.chars.length),
    };

    for (let cid = 0; cid < this.chars.length; cid++) {
      const ch = this.chars[cid];
      const rec = this.charToGroups.get(ch);
      if (!rec) continue;
      for (const sid of ALL_SYSTEM_IDS) {
        if (rec[sid].length > 1) {
          this.polyphoneFlags[sid][cid] = 1;
        }
      }
    }
  }

  getManifest(): Manifest {
    return this.manifest;
  }

  getRhymeSystems(): RhymeSystem[] {
    return this.rhymes.systems;
  }

  getRhymeSystem(id: RhymeSystemId): RhymeSystem {
    const sys = this.systemMap.get(id);
    if (!sys) throw new Error(`Unknown rhyme system: ${id}`);
    return sys;
  }

  getRhymeGroup(groupId: string): (RhymeGroup & { systemId: RhymeSystemId }) | undefined {
    return this.groupMap.get(groupId);
  }

  normalizeChar(ch: string): string {
    return this.rhymes.t2s[ch] ?? ch;
  }

  normalizeText(text: string): string {
    let out = '';
    for (const ch of text) {
      out += this.rhymes.t2s[ch] ?? ch;
    }
    return out;
  }

  getCharProfile(rawChar: string): CharRhymeProfile {
    const ch = this.normalizeChar(rawChar);
    const rec = this.charToGroups.get(ch) ?? {
      pingshui: [],
      cilin: [],
      guangyun: [],
      xinyun: [],
    };
    const pyStr = this.rhymes.pinyin[ch] ?? '';
    const pinyin = pyStr ? pyStr.split(',') : [];
    const polyphoneSystems: RhymeSystemId[] = [];
    for (const sid of ALL_SYSTEM_IDS) {
      if (rec[sid].length > 1) {
        polyphoneSystems.push(sid);
      }
    }
    return {
      char: ch,
      inputChar: rawChar,
      pinyin,
      bySystem: {
        pingshui: rec.pingshui,
        cilin: rec.cilin,
        guangyun: rec.guangyun,
        xinyun: rec.xinyun,
      },
      isMultiPinyin: pinyin.length > 1,
      polyphoneSystems,
    };
  }

  isCharPolyphone(ch: string, systemId: RhymeSystemId): boolean {
    const canon = this.normalizeChar(ch);
    const rec = this.charToGroups.get(canon);
    return (rec?.[systemId].length ?? 0) > 1;
  }

  /**
   * Compute exact poem-end counts for every group in a rhyme system (runs in ~2-4ms).
   */
  getGroupEndCounts(systemId: RhymeSystemId): Map<string, number> {
    const sys = this.getRhymeSystem(systemId);
    const endIdx = this.indices.end!;
    const counts = new Map<string, number>();

    for (const g of sys.groups) {
      let sum = 0;
      for (const ch of g.chars) {
        const cid = this.charToId.get(ch);
        if (cid !== undefined) {
          sum += endIdx[cid].length;
        }
      }
      counts.set(g.id, sum);
    }
    return counts;
  }

  async ensureGranularityLoaded(
    granularity: MatchGranularity,
    onProgress?: (msg: string) => void
  ): Promise<Int32Array[]> {
    const existing = this.indices[granularity];
    if (existing) return existing;

    const inflight = this.loadingIndices[granularity];
    if (inflight) return inflight;

    const fileMap: Record<MatchGranularity, string> = {
      end: 'end_index.bin.gz',
      rhyme: 'rhyme_index.bin.gz',
      clause: 'clause_index.bin.gz',
    };
    const labelMap: Record<MatchGranularity, string> = {
      end: '整首末字索引',
      rhyme: '句末韵脚索引',
      clause: '任一分句尾索引',
    };

    const p = (async () => {
      onProgress?.(`首次切换至「${labelMap[granularity]}」，正在载入压缩索引…`);
      const gz = await this.provider.fetchBinary(fileMap[granularity]);
      const raw = await decompressGzip(gz);
      const decoded = decodeInvertedIndex(raw);
      this.indices[granularity] = decoded;
      delete this.loadingIndices[granularity];
      return decoded;
    })();

    this.loadingIndices[granularity] = p;
    return p;
  }

  async search(
    query: SearchQuery,
    onProgress?: (msg: string) => void
  ): Promise<SearchResultSummary> {
    const t0 = performance.now();
    const index = await this.ensureGranularityLoaded(query.granularity, onProgress);

    const targetChars = new Set<string>();
    const queriedProfiles: CharRhymeProfile[] = [];
    const seenInputCanon = new Set<string>();

    if (query.mode === 'char') {
      const rawInput = query.charInput ?? '';
      for (const ch of rawInput) {
        if (!isCjkChar(ch)) continue;
        const canon = this.normalizeChar(ch);
        if (!seenInputCanon.has(canon)) {
          seenInputCanon.add(canon);
          targetChars.add(canon);
          queriedProfiles.push(this.getCharProfile(ch));
        }
      }
    } else {
      for (const gid of query.groupIds ?? []) {
        const g = this.groupMap.get(gid);
        if (!g) continue;
        for (const ch of g.chars) {
          targetChars.add(ch);
        }
      }
    }

    // Gather posting lists for target characters
    const postingsList: Int32Array[] = [];
    const polyFilter = query.polyphoneFilter ?? 'all';
    const polyFlags = this.polyphoneFlags[query.rhymeSystem];

    for (const ch of targetChars) {
      const cid = this.charToId.get(ch);
      if (cid === undefined) continue;
      // In char/rhyme mode, if filtering by polyphone at character level (for rhyme/clause granularities)
      if (query.granularity !== 'end' && polyFilter !== 'all') {
        const isPoly = polyFlags[cid] === 1;
        if (polyFilter === 'polyphone' && !isPoly) continue;
        if (polyFilter === 'unique' && isPoly) continue;
      }
      const arr = index[cid];
      if (arr && arr.length > 0) {
        postingsList.push(arr);
      }
    }

    const candidates = unionSortedPostings(postingsList, this.meta.totalPoems, this.scratchBitset);

    // Prepare fast filter lookup sets
    const dynastyMask = this.buildSmallMask(query.dynastyIds, this.manifest.dynasties.length);
    const collectionMask = this.buildSmallMask(query.collectionIds, this.manifest.collections.length);
    const genreMask = this.buildSmallMask(query.genreIds, this.manifest.genres.length);

    let authorMask: Uint8Array | null = null;
    const authorTerm = this.normalizeText((query.authorFilter ?? '').trim());
    if (authorTerm.length > 0) {
      authorMask = new Uint8Array(this.authors.length);
      for (let i = 0; i < this.authors.length; i++) {
        if (this.authors[i].includes(authorTerm)) {
          authorMask[i] = 1;
        }
      }
    }

    const needFilter =
      dynastyMask !== null ||
      collectionMask !== null ||
      genreMask !== null ||
      authorMask !== null ||
      (query.granularity === 'end' && polyFilter !== 'all');

    let matchedIds: Int32Array;
    if (!needFilter) {
      matchedIds = candidates;
    } else {
      const filtered: number[] = [];
      const { dynasty, collection, genre, authorId, endCharId } = this.meta;
      for (let i = 0; i < candidates.length; i++) {
        const pid = candidates[i];
        if (dynastyMask && !dynastyMask[dynasty[pid]]) continue;
        if (collectionMask && !collectionMask[collection[pid]]) continue;
        if (genreMask && !genreMask[genre[pid]]) continue;
        if (authorMask && !authorMask[authorId[pid]]) continue;
        if (query.granularity === 'end' && polyFilter !== 'all') {
          const isPoly = polyFlags[endCharId[pid]] === 1;
          if (polyFilter === 'polyphone' && !isPoly) continue;
          if (polyFilter === 'unique' && isPoly) continue;
        }
        filtered.push(pid);
      }
      matchedIds = Int32Array.from(filtered);
    }

    // Aggregate statistics across all matched poems
    const dCounts = new Int32Array(this.manifest.dynasties.length);
    const gCounts = new Int32Array(this.manifest.genres.length);
    const charCounts = new Map<number, number>();
    let polyphoneMatchCount = 0;

    const { dynasty, genre, endCharId } = this.meta;
    for (let i = 0; i < matchedIds.length; i++) {
      const pid = matchedIds[i];
      dCounts[dynasty[pid]]++;
      gCounts[genre[pid]]++;
      const ecid = endCharId[pid];
      if (polyFlags[ecid] === 1) {
        polyphoneMatchCount++;
      }
      charCounts.set(ecid, (charCounts.get(ecid) ?? 0) + 1);
    }

    const dynastyBreakdown = this.manifest.dynasties
      .map((d) => ({ id: d.id, name: d.name, count: dCounts[d.id] }))
      .filter((d) => d.count > 0);

    const genreBreakdown = this.manifest.genres
      .map((g) => ({ id: g.id, name: g.name, count: gCounts[g.id] }))
      .filter((g) => g.count > 0)
      .sort((a, b) => b.count - a.count);

    // For 'end' mode, charCounts reflects exact matched ending char; for rhyme/clause mode,
    // compute counts for targetChars directly from postings if > 1 char, else from endChar
    const topEndingChars: EndingCharStat[] = [];
    if (query.granularity === 'end') {
      const sorted = Array.from(charCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 36);
      for (const [cid, cnt] of sorted) {
        const ch = this.chars[cid];
        const profile = this.getCharProfile(ch);
        topEndingChars.push({
          char: ch,
          count: cnt,
          isPolyphone: polyFlags[cid] === 1,
          groups: profile.bySystem[query.rhymeSystem],
          pinyin: profile.pinyin,
        });
      }
    } else {
      // Intersect each target char's postings with matchedIds (only top chars by posting length)
      const matchedSet = matchedIds.length === candidates.length ? null : new Set<number>(matchedIds);
      const rankedChars: { cid: number; cnt: number }[] = [];
      for (const ch of targetChars) {
        const cid = this.charToId.get(ch);
        if (cid === undefined) continue;
        const arr = index[cid];
        if (!arr || arr.length === 0) continue;
        let cnt = arr.length;
        if (matchedSet) {
          cnt = 0;
          for (let j = 0; j < arr.length; j++) {
            if (matchedSet.has(arr[j])) cnt++;
          }
        }
        if (cnt > 0) rankedChars.push({ cid, cnt });
      }
      rankedChars.sort((a, b) => b.cnt - a.cnt);
      for (const { cid, cnt } of rankedChars.slice(0, 36)) {
        const ch = this.chars[cid];
        const profile = this.getCharProfile(ch);
        topEndingChars.push({
          char: ch,
          count: cnt,
          isPolyphone: polyFlags[cid] === 1,
          groups: profile.bySystem[query.rhymeSystem],
          pinyin: profile.pinyin,
        });
      }
    }

    return {
      totalMatches: matchedIds.length,
      matchedPoemIds: matchedIds,
      targetChars,
      queriedProfiles,
      dynastyBreakdown,
      genreBreakdown,
      topEndingChars,
      polyphoneMatchCount,
      elapsedMs: performance.now() - t0,
    };
  }

  private buildSmallMask(ids: number[] | undefined, size: number): Uint8Array | null {
    if (!ids || ids.length === 0) return null;
    const mask = new Uint8Array(size);
    for (const id of ids) {
      if (id >= 0 && id < size) mask[id] = 1;
    }
    return mask;
  }

  private async fetchBlock(blockId: number): Promise<RawPoemTuple[]> {
    const cached = this.blockCache.get(blockId);
    if (cached) {
      // Refresh LRU position
      this.blockCache.delete(blockId);
      this.blockCache.set(blockId, cached);
      return cached;
    }

    const inflight = this.inflightBlocks.get(blockId);
    if (inflight) return inflight;

    const padded = String(blockId).padStart(3, '0');
    const promise = (async () => {
      const gz = await this.provider.fetchBinary(`poems/b_${padded}.json.gz`);
      const tuples = await decompressJsonGz<RawPoemTuple[]>(gz);
      this.blockCache.set(blockId, tuples);
      if (this.blockCache.size > this.maxCachedBlocks) {
        const oldestKey = this.blockCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.blockCache.delete(oldestKey);
        }
      }
      this.inflightBlocks.delete(blockId);
      return tuples;
    })();

    this.inflightBlocks.set(blockId, promise);
    return promise;
  }

  async fetchPoems(
    poemIds: ArrayLike<number>,
    onProgress?: (loadedBlocks: number, totalBlocks: number) => void
  ): Promise<HydratedPoem[]> {
    const blockSize = this.manifest.blockSize;
    const neededBlocks = new Set<number>();
    for (let i = 0; i < poemIds.length; i++) {
      neededBlocks.add(Math.floor(poemIds[i] / blockSize));
    }

    const blockList = Array.from(neededBlocks).sort((a, b) => a - b);
    const totalBlocks = blockList.length;
    let loadedBlocks = 0;
    const loadedMap = new Map<number, RawPoemTuple[]>();

    // Fetch blocks in concurrent batches of 6
    const CONCURRENCY = 6;
    for (let i = 0; i < blockList.length; i += CONCURRENCY) {
      const batch = blockList.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map((bid) => this.fetchBlock(bid)));
      for (let j = 0; j < batch.length; j++) {
        loadedMap.set(batch[j], results[j]);
        loadedBlocks++;
      }
      onProgress?.(loadedBlocks, totalBlocks);
    }

    const out: HydratedPoem[] = new Array(poemIds.length);
    const { dynasty, collection, genre, authorId, endCharId } = this.meta;

    for (let i = 0; i < poemIds.length; i++) {
      const pid = poemIds[i];
      const bid = Math.floor(pid / blockSize);
      const offset = pid % blockSize;
      const tuple = loadedMap.get(bid)![offset];
      const dId = dynasty[pid];
      const cId = collection[pid];
      const gId = genre[pid];
      const endChar = this.chars[endCharId[pid]];

      out[i] = {
        id: pid,
        title: tuple[0],
        paragraphs: tuple[1],
        rhythmic: tuple[2] ?? '',
        author: this.authors[authorId[pid]],
        dynastyId: dId,
        dynasty: this.manifest.dynasties[dId].name,
        collectionId: cId,
        collection: this.manifest.collections[cId].name,
        genreId: gId,
        genre: this.manifest.genres[gId].name,
        endChar,
        endCharProfile: this.getCharProfile(endChar),
      };
    }

    return out;
  }
}
