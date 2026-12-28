import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { YunweiEngine } from '../src/engine/engine';
import { formatExportContent } from '../src/engine/exporter';
import { DataProvider } from '../src/engine/types';

class NodeFsProvider implements DataProvider {
  private baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  async fetchJson<T>(relativePath: string): Promise<T> {
    const raw = await readFile(path.join(this.baseDir, relativePath), 'utf-8');
    return JSON.parse(raw) as T;
  }

  async fetchBinary(relativePath: string): Promise<Uint8Array> {
    const buf = await readFile(path.join(this.baseDir, relativePath));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
}

describe('YunweiEngine offline sharded index', () => {
  let engine: YunweiEngine;

  beforeAll(async () => {
    const dataDir = path.resolve(process.cwd(), 'public/data');
    engine = new YunweiEngine(new NodeFsProvider(dataDir));
    await engine.init();
  });

  it('loads full corpus manifest including Ming/Qing dynasties and all 4 rhyme systems', () => {
    const manifest = engine.getManifest();
    expect(manifest.totalPoems).toBeGreaterThan(700_000);
    expect(manifest.dynasties.map((d) => d.name)).toContain('明');
    expect(manifest.dynasties.map((d) => d.name)).toContain('清');
    expect(manifest.dynasties.find((d) => d.name === '明')!.count).toBeGreaterThan(200_000);
    expect(manifest.dynasties.find((d) => d.name === '清')!.count).toBeGreaterThan(100_000);
    expect(manifest.rhymeSystems.map((s) => s.id)).toEqual([
      'pingshui',
      'cilin',
      'guangyun',
      'xinyun',
    ]);
    expect(engine.getRhymeSystem('pingshui').groups.length).toBe(106);
    expect(engine.getRhymeSystem('cilin').groups.length).toBe(33);
    expect(engine.getRhymeSystem('guangyun').groups.length).toBe(206);
    expect(engine.getRhymeSystem('xinyun').groups.length).toBe(28);
  });

  it('supports Traditional/Simplified equivalence and polyphone detection', () => {
    const simp = engine.getCharProfile('风');
    const trad = engine.getCharProfile('風');
    expect(simp.char).toBe('风');
    expect(trad.char).toBe('风');
    expect(simp.bySystem.pingshui.map((g) => g.name)).toContain('一东');
    expect(simp.bySystem.guangyun.length).toBeGreaterThan(0);

    // 「行」 is a classic polyphone/cross-rhyme character (下平七阳 / 下平八庚 / 去声二十三漾 / 去声二十四敬)
    const xing = engine.getCharProfile('行');
    expect(xing.bySystem.pingshui.length).toBeGreaterThan(1);
    expect(xing.polyphoneSystems).toContain('pingshui');
    expect(xing.isMultiPinyin).toBe(true);
  });

  it('searches by exact poem-final character (整首末字) and hydrates famous poems first', async () => {
    const res = await engine.search({
      mode: 'char',
      charInput: '風', // Traditional input should match canonical Simplified
      rhymeSystem: 'pingshui',
      granularity: 'end',
    });

    expect(res.totalMatches).toBeGreaterThan(1000);
    expect(res.elapsedMs).toBeLessThan(200);

    const top10 = await engine.fetchPoems(res.matchedPoemIds.subarray(0, 10));
    expect(top10.length).toBe(10);
    for (const p of top10) {
      expect(p.endChar).toBe('风');
      expect(p.paragraphs.length).toBeGreaterThan(0);
    }
  });

  it('searches by rhyme group across all 4 rhyme books', async () => {
    const psYiDong = engine
      .getRhymeSystem('pingshui')
      .groups.find((g) => g.name === '一东');
    expect(psYiDong).toBeDefined();

    const res = await engine.search({
      mode: 'rhyme',
      rhymeSystem: 'pingshui',
      groupIds: [psYiDong!.id],
      granularity: 'end',
    });
    expect(res.totalMatches).toBeGreaterThan(10_000);
    expect(res.topEndingChars.some((c) => c.char === '风' || c.char === '中' || c.char === '空')).toBe(true);

    // Guangyun 東 rhyme
    const gyDong = engine.getRhymeSystem('guangyun').groups[0];
    const resGy = await engine.search({
      mode: 'rhyme',
      rhymeSystem: 'guangyun',
      groupIds: [gyDong.id],
      granularity: 'end',
    });
    expect(resGy.totalMatches).toBeGreaterThan(5000);
  });

  it('distinguishes 整首末字 < 句末韵脚 <= 任一分句尾 granularities', async () => {
    const qBase = {
      mode: 'char' as const,
      charInput: '月',
      rhymeSystem: 'pingshui' as const,
    };
    const rEnd = await engine.search({ ...qBase, granularity: 'end' });
    const rRhyme = await engine.search({ ...qBase, granularity: 'rhyme' });
    const rClause = await engine.search({ ...qBase, granularity: 'clause' });

    expect(rEnd.totalMatches).toBeGreaterThan(100);
    expect(rRhyme.totalMatches).toBeGreaterThan(rEnd.totalMatches);
    expect(rClause.totalMatches).toBeGreaterThan(rRhyme.totalMatches);
  });

  it('supports dynasty, genre, author, and polyphone filters', async () => {
    const tang = engine.getManifest().dynasties.find((d) => d.name === '唐')!;
    const res = await engine.search({
      mode: 'char',
      charInput: '月',
      rhymeSystem: 'pingshui',
      granularity: 'end',
      dynastyIds: [tang.id],
      authorFilter: '李白',
    });
    expect(res.totalMatches).toBeGreaterThan(0);
    const poems = await engine.fetchPoems(res.matchedPoemIds);
    for (const p of poems) {
      expect(p.dynasty).toBe('唐');
      expect(p.author).toContain('李白');
      expect(p.endChar).toBe('月');
    }
  });

  it('queries Ming and Qing dynasty poems and Ci accurately', async () => {
    const ming = engine.getManifest().dynasties.find((d) => d.name === '明')!;
    const qing = engine.getManifest().dynasties.find((d) => d.name === '清')!;
    const ciGenre = engine.getManifest().genres.find((g) => g.name === '词')!;

    const mingRes = await engine.search({
      mode: 'char',
      charInput: '风',
      rhymeSystem: 'pingshui',
      granularity: 'end',
      dynastyIds: [ming.id],
      authorFilter: '高启',
    });
    expect(mingRes.totalMatches).toBeGreaterThan(0);
    const mingPoems = await engine.fetchPoems(mingRes.matchedPoemIds.subarray(0, 5));
    for (const p of mingPoems) {
      expect(p.dynasty).toBe('明');
      expect(p.author).toContain('高启');
      expect(p.endChar).toBe('风');
    }

    const qingRes = await engine.search({
      mode: 'char',
      charInput: '花',
      rhymeSystem: 'pingshui',
      granularity: 'end',
      dynastyIds: [qing.id],
      authorFilter: '龚自珍',
    });
    expect(qingRes.totalMatches).toBeGreaterThan(0);
    const qingPoems = await engine.fetchPoems(qingRes.matchedPoemIds.subarray(0, 5));
    for (const p of qingPoems) {
      expect(p.dynasty).toBe('清');
      expect(p.author).toContain('龚自珍');
      expect(p.endChar).toBe('花');
    }

    const qingCiRes = await engine.search({
      mode: 'char',
      charInput: '月',
      rhymeSystem: 'cilin',
      granularity: 'end',
      dynastyIds: [qing.id],
      genreIds: [ciGenre.id],
      authorFilter: '陈维崧',
    });
    expect(qingCiRes.totalMatches).toBeGreaterThan(0);
    const qingCi = await engine.fetchPoems(qingCiRes.matchedPoemIds.subarray(0, 5));
    for (const p of qingCi) {
      expect(p.dynasty).toBe('清');
      expect(p.genre).toBe('词');
      expect(p.author).toContain('陈维崧');
      expect(p.endChar).toBe('月');
    }
  });

  it('exports hydrated poems to CSV, JSON, and Markdown cleanly', async () => {
    const res = await engine.search({
      mode: 'char',
      charInput: '山',
      rhymeSystem: 'pingshui',
      granularity: 'end',
    });
    const sample = await engine.fetchPoems(res.matchedPoemIds.subarray(0, 5));
    const ctx = {
      queryLabel: '尾字「山」',
      granularityLabel: '整首末字',
      rhymeSystemName: '平水韵',
      rhymeSystemId: 'pingshui' as const,
      totalMatches: res.totalMatches,
    };

    const csv = formatExportContent(sample, 'csv', ctx);
    expect(csv.content.startsWith('\uFEFF')).toBe(true);
    expect(csv.content.split('\r\n').length).toBe(6);

    const js = formatExportContent(sample, 'json', ctx);
    const parsed = JSON.parse(js.content);
    expect(parsed.poems.length).toBe(5);

    const md = formatExportContent(sample, 'markdown', ctx);
    expect(md.content).toContain('# 韵尾检索结果');
    expect(md.content).toContain('## 1. 《');
  });
});
