import { HydratedPoem, RhymeSystemId } from './types';

export type ExportFormat = 'csv' | 'json' | 'markdown';

export interface ExportContext {
  queryLabel: string;
  granularityLabel: string;
  rhymeSystemName: string;
  rhymeSystemId: RhymeSystemId;
  totalMatches: number;
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function formatExportContent(
  poems: HydratedPoem[],
  format: ExportFormat,
  ctx: ExportContext
): { content: string; mime: string; ext: string } {
  if (format === 'json') {
    const payload = {
      meta: {
        exportedAt: new Date().toISOString(),
        query: ctx.queryLabel,
        granularity: ctx.granularityLabel,
        rhymeSystem: ctx.rhymeSystemName,
        totalMatches: ctx.totalMatches,
        exportedCount: poems.length,
      },
      poems: poems.map((p) => {
        const groups = p.endCharProfile.bySystem[ctx.rhymeSystemId];
        return {
          title: p.title,
          author: p.author,
          dynasty: p.dynasty,
          collection: p.collection,
          genre: p.genre,
          rhythmic: p.rhythmic || undefined,
          endChar: p.endChar,
          pinyin: p.endCharProfile.pinyin,
          rhymeGroups: groups.map((g) => `${g.section}·${g.name}`),
          isPolyphone: groups.length > 1,
          paragraphs: p.paragraphs,
        };
      }),
    };
    return {
      content: JSON.stringify(payload, null, 2),
      mime: 'application/json;charset=utf-8',
      ext: 'json',
    };
  }

  if (format === 'csv') {
    const header = [
      '序号',
      '篇名',
      '作者',
      '朝代',
      '体裁',
      '典籍',
      '末字',
      '拼音',
      `${ctx.rhymeSystemName}韵部`,
      '多音/跨韵',
      '正文',
    ];
    const lines = [header.map(escapeCsvField).join(',')];
    for (let i = 0; i < poems.length; i++) {
      const p = poems[i];
      const groups = p.endCharProfile.bySystem[ctx.rhymeSystemId];
      const row = [
        String(i + 1),
        p.title,
        p.author,
        p.dynasty,
        p.genre,
        p.collection,
        p.endChar,
        p.endCharProfile.pinyin.join(' / '),
        groups.map((g) => `${g.section}·${g.name}`).join('；'),
        groups.length > 1 ? '是' : '否',
        p.paragraphs.join(' '),
      ];
      lines.push(row.map(escapeCsvField).join(','));
    }
    // Prepend UTF-8 BOM for seamless Excel compatibility on Windows/macOS
    return {
      content: '\uFEFF' + lines.join('\r\n'),
      mime: 'text/csv;charset=utf-8',
      ext: 'csv',
    };
  }

  // Markdown
  const mdLines: string[] = [
    `# 韵尾检索结果 · ${ctx.queryLabel}`,
    '',
    `- **检索模式**：${ctx.granularityLabel}`,
    `- **韵书标准**：${ctx.rhymeSystemName}`,
    `- **命中总数**：${ctx.totalMatches.toLocaleString('zh-CN')} 首（本次导出 ${poems.length.toLocaleString('zh-CN')} 首）`,
    `- **导出时间**：${new Date().toLocaleString('zh-CN')}`,
    '',
    '---',
    '',
  ];

  for (let i = 0; i < poems.length; i++) {
    const p = poems[i];
    const groups = p.endCharProfile.bySystem[ctx.rhymeSystemId];
    const rhymeStr =
      groups.length > 0
        ? groups.map((g) => `${g.section}·${g.name}`).join(' / ')
        : '未收';
    const polyTag = groups.length > 1 ? '（多音/跨韵）' : '';
    mdLines.push(`## ${i + 1}. 《${p.title}》`);
    mdLines.push(
      `> ${p.dynasty} · **${p.author}** · ${p.genre} · ${p.collection} ｜ 末字「${p.endChar}」${rhymeStr}${polyTag}`
    );
    mdLines.push('');
    for (const para of p.paragraphs) {
      mdLines.push(para);
    }
    mdLines.push('');
  }

  return {
    content: mdLines.join('\n'),
    mime: 'text/markdown;charset=utf-8',
    ext: 'md',
  };
}

export function triggerBrowserDownload(
  content: string,
  mime: string,
  filename: string
): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
