export type RhymeSystemId = 'pingshui' | 'cilin' | 'guangyun' | 'xinyun';

export type MatchGranularity = 'end' | 'rhyme' | 'clause';

export type PolyphoneFilter = 'all' | 'unique' | 'polyphone';

export interface RhymeGroup {
  id: string;
  name: string;
  shortName: string;
  section: string;
  tone: string;
  subtitle: string;
  chars: string;
}

export interface RhymeSystem {
  id: RhymeSystemId;
  name: string;
  shortName: string;
  description: string;
  sections: string[];
  groups: RhymeGroup[];
}

export interface RhymesData {
  systems: RhymeSystem[];
  t2s: Record<string, string>;
  pinyin: Record<string, string>;
}

export interface CatalogItem {
  id: number;
  name: string;
  count: number;
}

export interface Manifest {
  version: number;
  builtAt: string;
  totalPoems: number;
  totalAuthors: number;
  totalIndexedChars: number;
  blockSize: number;
  numBlocks: number;
  dynasties: CatalogItem[];
  collections: CatalogItem[];
  genres: CatalogItem[];
  rhymeSystems: {
    id: RhymeSystemId;
    name: string;
    shortName: string;
    groupCount: number;
  }[];
  sizes: Record<string, number>;
}

export interface RhymeGroupRef {
  systemId: RhymeSystemId;
  groupId: string;
  name: string;
  shortName: string;
  section: string;
  tone: string;
  subtitle: string;
}

export interface CharRhymeProfile {
  char: string;
  inputChar: string;
  pinyin: string[];
  bySystem: Record<RhymeSystemId, RhymeGroupRef[]>;
  isMultiPinyin: boolean;
  polyphoneSystems: RhymeSystemId[];
}

export interface SearchQuery {
  mode: 'char' | 'rhyme';
  charInput?: string;
  rhymeSystem: RhymeSystemId;
  groupIds?: string[];
  granularity: MatchGranularity;
  dynastyIds?: number[];
  collectionIds?: number[];
  genreIds?: number[];
  authorFilter?: string;
  polyphoneFilter?: PolyphoneFilter;
}

export interface EndingCharStat {
  char: string;
  count: number;
  isPolyphone: boolean;
  groups: RhymeGroupRef[];
  pinyin: string[];
}

export interface SearchResultSummary {
  totalMatches: number;
  matchedPoemIds: Int32Array;
  targetChars: Set<string>;
  queriedProfiles: CharRhymeProfile[];
  dynastyBreakdown: CatalogItem[];
  genreBreakdown: CatalogItem[];
  topEndingChars: EndingCharStat[];
  polyphoneMatchCount: number;
  elapsedMs: number;
}

export type RawPoemTuple = [string, string[]] | [string, string[], string];

export interface HydratedPoem {
  id: number;
  title: string;
  author: string;
  dynasty: string;
  dynastyId: number;
  collection: string;
  collectionId: number;
  genre: string;
  genreId: number;
  rhythmic: string;
  paragraphs: string[];
  endChar: string;
  endCharProfile: CharRhymeProfile;
}

export interface DataProvider {
  fetchJson<T>(relativePath: string): Promise<T>;
  fetchBinary(relativePath: string): Promise<Uint8Array>;
}
