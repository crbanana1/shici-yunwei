import './styles/main.css';
import { BrowserFetchProvider, YunweiEngine } from './engine/engine';
import { ExportFormat, formatExportContent, triggerBrowserDownload } from './engine/exporter';
import {
  HydratedPoem,
  MatchGranularity,
  PolyphoneFilter,
  RhymeSystemId,
  SearchResultSummary,
} from './engine/types';
import { escapeHtml, renderHighlightedParagraphs } from './ui/highlight';

const GRANULARITY_META: Record<MatchGranularity, { label: string; tip: string }> = {
  end: { label: '整首末字', tip: '严格匹配整首诗词的最后一个汉字' },
  rhyme: { label: '句末韵脚', tip: '匹配诗中任意句末（。！？处及首句入韵位）' },
  clause: { label: '任一分句尾', tip: '匹配全篇任意分句末尾（含逗号等断句处）' },
};

const QUICK_EXAMPLES = [
  { label: '风', val: '风' },
  { label: '月', val: '月' },
  { label: '春', val: '春' },
  { label: '山', val: '山' },
  { label: '酒', val: '酒' },
  { label: '行（多音）', val: '行' },
  { label: '風（繁体）', val: '風' },
  { label: '花雪（多字）', val: '花雪' },
];

interface AppState {
  ready: boolean;
  bootMessage: string;
  bootError: string;
  theme: 'light' | 'dark';

  mode: 'char' | 'rhyme';
  charInput: string;
  rhymeSystem: RhymeSystemId;
  selectedSection: string; // 'ALL' or section name
  rhymeFilterText: string;
  selectedGroupIds: string[];
  granularity: MatchGranularity;

  dynastyId: number | null;
  genreId: number | null;
  authorFilter: string;
  polyphoneFilter: PolyphoneFilter;

  page: number;
  pageSize: number;
  exportScope: 'page' | '500' | '2000' | 'all';

  loadingStatus: string;
  exportStatus: string;

  summary: SearchResultSummary | null;
  pagePoems: HydratedPoem[];
}

const engine = new YunweiEngine(new BrowserFetchProvider('./data'));
const groupEndCountCache = new Map<RhymeSystemId, Map<string, number>>();

const initialTheme: 'light' | 'dark' = (() => {
  try {
    const saved = localStorage.getItem('yunwei-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
})();

const state: AppState = {
  ready: false,
  bootMessage: '正在连接离线索引分片…',
  bootError: '',
  theme: initialTheme,

  mode: 'char',
  charInput: '风',
  rhymeSystem: 'pingshui',
  selectedSection: 'ALL',
  rhymeFilterText: '',
  selectedGroupIds: ['ps_000'],
  granularity: 'end',

  dynastyId: null,
  genreId: null,
  authorFilter: '',
  polyphoneFilter: 'all',

  page: 1,
  pageSize: 24,
  exportScope: '500',

  loadingStatus: '',
  exportStatus: '',

  summary: null,
  pagePoems: [],
};

document.documentElement.dataset.theme = state.theme;

const rootEl = document.getElementById('app')!;
let searchSeq = 0;
let authorDebounceTimer: number | undefined;

function applyTheme(theme: 'light' | 'dark'): void {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem('yunwei-theme', theme);
  } catch {
    // ignore
  }
}

function getGroupCounts(sysId: RhymeSystemId): Map<string, number> {
  let cached = groupEndCountCache.get(sysId);
  if (!cached) {
    cached = engine.getGroupEndCounts(sysId);
    groupEndCountCache.set(sysId, cached);
  }
  return cached;
}

function getQueryLabel(): string {
  if (state.mode === 'char') {
    const cleaned = state.charInput.trim();
    return cleaned ? `尾字「${cleaned}」` : '未指定尾字';
  }
  const names = state.selectedGroupIds
    .map((id) => engine.getRhymeGroup(id)?.shortName)
    .filter(Boolean);
  return names.length > 0 ? `韵部「${names.join('、')}」` : '未选韵部';
}

async function runSearch(resetPage = true): Promise<void> {
  if (!state.ready) return;
  const seq = ++searchSeq;
  if (resetPage) state.page = 1;

  state.loadingStatus = '';
  const summary = await engine.search(
    {
      mode: state.mode,
      charInput: state.charInput,
      rhymeSystem: state.rhymeSystem,
      groupIds: state.selectedGroupIds,
      granularity: state.granularity,
      dynastyIds: state.dynastyId !== null ? [state.dynastyId] : undefined,
      genreIds: state.genreId !== null ? [state.genreId] : undefined,
      authorFilter: state.authorFilter,
      polyphoneFilter: state.polyphoneFilter,
    },
    (msg) => {
      if (seq === searchSeq) {
        state.loadingStatus = msg;
        renderDynamicRegions();
      }
    }
  );

  if (seq !== searchSeq) return;
  state.summary = summary;
  state.loadingStatus = '';
  await loadCurrentPage(seq);
}

async function loadCurrentPage(seq = searchSeq): Promise<void> {
  const summary = state.summary;
  if (!summary || summary.totalMatches === 0) {
    state.pagePoems = [];
    renderDynamicRegions();
    return;
  }

  const totalPages = Math.max(1, Math.ceil(summary.totalMatches / state.pageSize));
  if (state.page > totalPages) state.page = totalPages;

  const start = (state.page - 1) * state.pageSize;
  const end = Math.min(summary.totalMatches, start + state.pageSize);
  const slice = summary.matchedPoemIds.subarray(start, end);

  state.loadingStatus = '正在解压本页诗词正文…';
  renderDynamicRegions();

  const poems = await engine.fetchPoems(slice);
  if (seq !== searchSeq) return;

  state.pagePoems = poems;
  state.loadingStatus = '';
  renderDynamicRegions();
}

async function handleExport(format: ExportFormat): Promise<void> {
  const summary = state.summary;
  if (!summary || summary.totalMatches === 0 || state.exportStatus) return;

  let idsToExport: ArrayLike<number>;
  if (state.exportScope === 'page') {
    const start = (state.page - 1) * state.pageSize;
    const end = Math.min(summary.totalMatches, start + state.pageSize);
    idsToExport = summary.matchedPoemIds.subarray(start, end);
  } else if (state.exportScope === '500') {
    idsToExport = summary.matchedPoemIds.subarray(0, Math.min(500, summary.totalMatches));
  } else if (state.exportScope === '2000') {
    idsToExport = summary.matchedPoemIds.subarray(0, Math.min(2000, summary.totalMatches));
  } else {
    idsToExport = summary.matchedPoemIds;
  }

  state.exportStatus = `正在准备导出 ${idsToExport.length.toLocaleString('zh-CN')} 首诗词…`;
  renderDynamicRegions();

  try {
    const poems = await engine.fetchPoems(idsToExport, (done, total) => {
      state.exportStatus = `正在解压诗词分片（${done} / ${total}）以生成导出文件…`;
      renderDynamicRegions();
    });

    const sys = engine.getRhymeSystem(state.rhymeSystem);
    const { content, mime, ext } = formatExportContent(poems, format, {
      queryLabel: getQueryLabel(),
      granularityLabel: GRANULARITY_META[state.granularity].label,
      rhymeSystemName: sys.shortName,
      rhymeSystemId: state.rhymeSystem,
      totalMatches: summary.totalMatches,
    });

    const safeName = getQueryLabel().replace(/[「」/\\:*?"<>|]/g, '_');
    const filename = `韵尾_${safeName}_${GRANULARITY_META[state.granularity].label}_${poems.length}首.${ext}`;
    triggerBrowserDownload(content, mime, filename);
  } finally {
    state.exportStatus = '';
    renderDynamicRegions();
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderBoot(): void {
  rootEl.innerHTML = `
    <div class="app-shell">
      <header class="site-header">
        <div class="brand">
          <div class="seal-mark">韵尾</div>
          <div class="brand-text">
            <h1>韵尾</h1>
            <p class="brand-subtitle">中华古诗词尾字与韵部纯离线检索引擎</p>
          </div>
        </div>
      </header>
      <main class="boot-panel">
        <div class="boot-seal">韵</div>
        <h2>${state.bootError ? '离线索引载入失败' : '正在展开典籍韵表'}</h2>
        <p>${escapeHtml(state.bootError || state.bootMessage)}</p>
      </main>
    </div>
  `;
}

function renderFullShell(): void {
  const manifest = engine.getManifest();
  const sys = engine.getRhymeSystem(state.rhymeSystem);

  rootEl.innerHTML = `
    <div class="app-shell">
      <header class="site-header">
        <div class="brand">
          <div class="seal-mark" aria-hidden="true">韵尾</div>
          <div class="brand-text">
            <h1>韵尾</h1>
            <p class="brand-subtitle">
              纯离线古诗词韵部与尾字检索 · 收录 ${manifest.totalPoems.toLocaleString('zh-CN')} 首 · ${manifest.totalAuthors.toLocaleString('zh-CN')} 位作者
            </p>
          </div>
        </div>
        <div class="header-actions">
          <span class="status-badge" title="所有检索均在浏览器本地分片索引中完成，零服务端依赖">
            <span class="status-dot"></span>纯离线就绪
          </span>
          <button id="theme-toggle" class="theme-btn" type="button">
            ${state.theme === 'dark' ? '☀ 宣纸浅色' : '☾ 墨砚深色'}
          </button>
        </div>
      </header>

      <section class="workbench" aria-label="检索控制台">
        <div class="workbench-top">
          <div class="segmented" role="tablist" aria-label="检索方式">
            <button id="mode-char" role="tab" aria-selected="${state.mode === 'char'}" class="${state.mode === 'char' ? 'active' : ''}" type="button">
              按尾字检索
            </button>
            <button id="mode-rhyme" role="tab" aria-selected="${state.mode === 'rhyme'}" class="${state.mode === 'rhyme' ? 'active' : ''}" type="button">
              按韵部检索
            </button>
          </div>

          <div class="granularity-bar">
            <span class="control-label">匹配位置</span>
            <div class="gran-pills" role="group" aria-label="匹配位置粒度">
              ${(['end', 'rhyme', 'clause'] as MatchGranularity[])
                .map(
                  (g) => `
                  <button
                    type="button"
                    class="gran-pill ${state.granularity === g ? 'active' : ''}"
                    data-granularity="${g}"
                    title="${GRANULARITY_META[g].tip}"
                  >${GRANULARITY_META[g].label}</button>
                `
                )
                .join('')}
            </div>
          </div>
        </div>

        <div class="rhymebook-bar" role="group" aria-label="韵书标准">
          <span class="control-label">韵书标准</span>
          ${engine
            .getRhymeSystems()
            .map(
              (s) => `
              <button
                type="button"
                class="rhymebook-tab ${state.rhymeSystem === s.id ? 'active' : ''}"
                data-system="${s.id}"
              >${escapeHtml(s.name)}</button>
            `
            )
            .join('')}
          <span class="rhymebook-desc">${escapeHtml(sys.description)}</span>
        </div>

        <div id="mode-panel"></div>
      </section>

      <div id="dynamic-region"></div>

      <footer class="site-footer">
        <span>数据来源：chinese-poetry（全唐诗/全宋诗/全宋词/元曲/诗经/楚辞/五代诗词/曹操/纳兰性德）、Werneror/Poetry（明清诗词）、广韵（ytenx）、平水韵、词林正韵、中华新韵、OpenCC</span>
        <span>纯前端分片压缩索引 · 支持离线缓存与全量导出</span>
      </footer>
    </div>
  `;

  bindShellEvents();
  renderModePanel();
  renderDynamicRegions();
}

function renderModePanel(): void {
  const container = document.getElementById('mode-panel');
  if (!container) return;

  if (state.mode === 'char') {
    container.innerHTML = `
      <div class="char-search-area">
        <form id="char-search-form" class="search-row">
          <div class="char-input-wrap">
            <input
              id="char-input"
              class="char-input"
              type="text"
              value="${escapeHtml(state.charInput)}"
              placeholder="输入一个或多个汉字（繁简皆可，如：风、月、風、花雪）"
              autocomplete="off"
            />
          </div>
          <button id="char-submit-btn" class="primary-btn" type="submit">检索诗词</button>
        </form>
        <div class="quick-examples">
          <span>示例：</span>
          ${QUICK_EXAMPLES.map(
            (ex) =>
              `<button type="button" class="example-chip" data-example="${escapeHtml(ex.val)}">${escapeHtml(ex.label)}</button>`
          ).join('')}
        </div>
        <div id="char-dossier-host"></div>
      </div>
    `;

    const form = document.getElementById('char-search-form') as HTMLFormElement;
    const input = document.getElementById('char-input') as HTMLInputElement;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      state.charInput = input.value.trim();
      void runSearch(true);
    });

    container.querySelectorAll<HTMLButtonElement>('.example-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.charInput = btn.dataset.example ?? '';
        input.value = state.charInput;
        void runSearch(true);
      });
    });

    renderCharDossier();
    return;
  }

  // Rhyme book browser mode
  const sys = engine.getRhymeSystem(state.rhymeSystem);
  const counts = getGroupCounts(state.rhymeSystem);
  const filterNorm = engine.normalizeText(state.rhymeFilterText.trim());

  const filteredGroups = sys.groups.filter((g) => {
    if (state.selectedSection !== 'ALL' && g.section !== state.selectedSection) return false;
    if (!filterNorm) return true;
    return (
      g.name.includes(filterNorm) ||
      g.subtitle.includes(filterNorm) ||
      g.chars.includes(filterNorm)
    );
  });

  const selectedSet = new Set(state.selectedGroupIds);
  const activeGroups = sys.groups.filter((g) => selectedSet.has(g.id));

  container.innerHTML = `
    <div class="rhyme-explorer">
      <div class="rhyme-explorer-controls">
        <div class="section-tabs" role="group" aria-label="声部筛选">
          <button type="button" class="section-tab ${state.selectedSection === 'ALL' ? 'active' : ''}" data-section="ALL">
            全部（${sys.groups.length}）
          </button>
          ${sys.sections
            .map((sec) => {
              const cnt = sys.groups.filter((g) => g.section === sec).length;
              return `<button type="button" class="section-tab ${state.selectedSection === sec ? 'active' : ''}" data-section="${escapeHtml(sec)}">${escapeHtml(sec)}（${cnt}）</button>`;
            })
            .join('')}
        </div>
        <input
          id="rhyme-filter-input"
          class="rhyme-filter-input"
          type="text"
          value="${escapeHtml(state.rhymeFilterText)}"
          placeholder="筛选韵部名或输入例字定位…"
        />
      </div>

      <div class="rhyme-grid" role="listbox" aria-label="韵部列表">
        ${filteredGroups
          .map((g) => {
            const cnt = counts.get(g.id) ?? 0;
            const isActive = selectedSet.has(g.id);
            return `
              <button
                type="button"
                class="rhyme-group-btn ${isActive ? 'active' : ''}"
                data-group-id="${g.id}"
                title="${escapeHtml(g.section)} · ${escapeHtml(g.name)}（共收 ${g.chars.length} 字，整首末字命中 ${cnt.toLocaleString('zh-CN')} 首；按住 Ctrl/Cmd 可多选）"
              >
                <div class="rg-top">
                  <span class="rg-name">${escapeHtml(g.name)}</span>
                  <span class="rg-count">${cnt.toLocaleString('zh-CN')}</span>
                </div>
                <span class="rg-sub">${escapeHtml(g.subtitle)} · ${g.chars.length}字</span>
              </button>
            `;
          })
          .join('')}
      </div>

      ${
        activeGroups.length > 0
          ? `
        <div class="group-chars-drawer">
          <div class="group-chars-header">
            <span class="group-chars-title">
              已选韵部字表：${activeGroups.map((g) => `${g.section}·${g.name}`).join(' + ')}（共 ${activeGroups.reduce((s, g) => s + g.chars.length, 0)} 字，点击单字可直查该字结尾）
            </span>
            <span class="group-chars-legend">
              <span class="dot-sample">●</span> 琥珀色标点表示该字在「${escapeHtml(sys.shortName)}」中为多音/跨韵字
            </span>
          </div>
          <div class="group-chars-list">
            ${activeGroups
              .flatMap((g) => Array.from(g.chars))
              .filter((ch, idx, arr) => arr.indexOf(ch) === idx)
              .map((ch) => {
                const isPoly = engine.isCharPolyphone(ch, state.rhymeSystem);
                const prof = isPoly ? engine.getCharProfile(ch) : null;
                const tip = isPoly
                  ? `「${ch}」为多音/跨韵字：${prof!.bySystem[state.rhymeSystem].map((r) => `${r.section}·${r.name}`).join(' / ')}`
                  : `点击检索以「${ch}」结尾的诗词`;
                return `<button type="button" class="rhyme-char-tile ${isPoly ? 'is-poly' : ''}" data-jump-char="${escapeHtml(ch)}" title="${escapeHtml(tip)}">${escapeHtml(ch)}</button>`;
              })
              .join('')}
          </div>
        </div>
      `
          : ''
      }
    </div>
  `;

  container.querySelectorAll<HTMLButtonElement>('.section-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedSection = btn.dataset.section ?? 'ALL';
      renderModePanel();
    });
  });

  const filterInput = document.getElementById('rhyme-filter-input') as HTMLInputElement;
  filterInput.addEventListener('input', () => {
    state.rhymeFilterText = filterInput.value;
    const pos = filterInput.selectionStart ?? filterInput.value.length;
    renderModePanel();
    const reInput = document.getElementById('rhyme-filter-input') as HTMLInputElement | null;
    if (reInput) {
      reInput.focus();
      reInput.setSelectionRange(pos, pos);
    }
  });

  container.querySelectorAll<HTMLButtonElement>('.rhyme-group-btn').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      const gid = btn.dataset.groupId!;
      if (ev.metaKey || ev.ctrlKey) {
        if (state.selectedGroupIds.includes(gid)) {
          if (state.selectedGroupIds.length > 1) {
            state.selectedGroupIds = state.selectedGroupIds.filter((id) => id !== gid);
          }
        } else {
          state.selectedGroupIds = [...state.selectedGroupIds, gid];
        }
      } else {
        state.selectedGroupIds = [gid];
      }
      renderModePanel();
      void runSearch(true);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-jump-char]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ch = btn.dataset.jumpChar!;
      state.mode = 'char';
      state.charInput = ch;
      renderFullShell();
      void runSearch(true);
    });
  });
}

function renderCharDossier(): void {
  const host = document.getElementById('char-dossier-host');
  if (!host) return;
  const profiles = state.summary?.queriedProfiles ?? [];
  if (profiles.length === 0) {
    host.innerHTML = '';
    return;
  }

  const sysNames: { id: RhymeSystemId; label: string }[] = [
    { id: 'pingshui', label: '平水韵' },
    { id: 'cilin', label: '词林正韵' },
    { id: 'guangyun', label: '广韵' },
    { id: 'xinyun', label: '中华新韵' },
  ];

  const sysLabelMap: Record<RhymeSystemId, string> = {
    pingshui: '平水韵',
    cilin: '词林正韵',
    guangyun: '广韵',
    xinyun: '中华新韵',
  };

  const formatRefLabel = (section: string, name: string): string =>
    name.includes(section) ? name : `${section}·${name}`;

  host.innerHTML = `
    <div class="dossier-list">
      ${profiles
        .map((prof) => {
          const activeGroups = prof.bySystem[state.rhymeSystem];
          const isPolyActive = activeGroups.length > 1;
          const otherPolyNames = prof.polyphoneSystems
            .filter((sid) => sid !== state.rhymeSystem)
            .map((sid) => sysLabelMap[sid]);
          return `
            <div class="dossier-card">
              <div class="dossier-glyph">
                <span class="char-big">${escapeHtml(prof.char)}</span>
                <span class="char-py">${escapeHtml(prof.pinyin.slice(0, 2).join(' / ') || '—')}</span>
              </div>
              <div class="dossier-meta">
                <div class="dossier-head">
                  ${
                    prof.inputChar !== prof.char
                      ? `<span class="t2s-tag">繁简归并：${escapeHtml(prof.inputChar)} → ${escapeHtml(prof.char)}</span>`
                      : ''
                  }
                  ${
                    isPolyActive
                      ? `<span class="poly-badge">⚠ 多音/跨韵字（当前韵书含 ${activeGroups.length} 个韵部）</span>`
                      : otherPolyNames.length > 0
                        ? `<span class="poly-badge">跨韵提示（${escapeHtml(otherPolyNames.join('、'))}含多韵）</span>`
                        : prof.isMultiPinyin
                          ? `<span class="poly-badge">多音字（${escapeHtml(prof.pinyin.join(' / '))}）</span>`
                          : ''
                  }
                </div>
                <div class="dossier-systems">
                  ${sysNames
                    .map(({ id, label }) => {
                      const refs = prof.bySystem[id];
                      const itemsHtml =
                        refs.length > 0
                          ? refs
                              .map((r) => {
                                const refText = formatRefLabel(r.section, r.name);
                                return `<button type="button" class="rhyme-jump-btn" data-jump-sys="${id}" data-jump-group="${r.groupId}" title="点击转入「${label} · ${escapeHtml(refText)}」韵部检索">${escapeHtml(refText)}</button>`;
                              })
                              .join('')
                          : `<span style="color:var(--text-muted)">未收录</span>`;
                      return `
                        <div class="dossier-sys-row">
                          <span class="dossier-sys-name">${label}</span>
                          ${itemsHtml}
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;

  host.querySelectorAll<HTMLButtonElement>('[data-jump-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sysId = btn.dataset.jumpSys as RhymeSystemId;
      const gid = btn.dataset.jumpGroup!;
      state.mode = 'rhyme';
      state.rhymeSystem = sysId;
      state.selectedSection = 'ALL';
      state.rhymeFilterText = '';
      state.selectedGroupIds = [gid];
      renderFullShell();
      void runSearch(true);
    });
  });
}

function renderDynamicRegions(): void {
  if (state.mode === 'char') {
    renderCharDossier();
  }

  const host = document.getElementById('dynamic-region');
  if (!host) return;

  const summary = state.summary;
  const manifest = engine.getManifest();
  const sys = engine.getRhymeSystem(state.rhymeSystem);

  const hasActiveFilter =
    state.dynastyId !== null ||
    state.genreId !== null ||
    state.authorFilter.trim().length > 0 ||
    state.polyphoneFilter !== 'all';

  const facetsHtml = `
    <section class="facets-bar" aria-label="多维筛选">
      <div class="facet-row">
        <span class="control-label">朝代</span>
        <div class="facet-chips">
          <button type="button" class="facet-chip ${state.dynastyId === null ? 'active' : ''}" data-dynasty="ALL">
            全部
          </button>
          ${manifest.dynasties
            .map((d) => {
              const hit = summary?.dynastyBreakdown.find((x) => x.id === d.id)?.count ?? 0;
              return `
                <button type="button" class="facet-chip ${state.dynastyId === d.id ? 'active' : ''}" data-dynasty="${d.id}">
                  ${escapeHtml(d.name)} <span class="cnt">${hit.toLocaleString('zh-CN')}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>

      <div class="facet-row">
        <span class="control-label">体裁</span>
        <select id="genre-select" class="facet-select" aria-label="按体裁筛选">
          <option value="ALL" ${state.genreId === null ? 'selected' : ''}>全部体裁</option>
          ${manifest.genres
            .map((g) => {
              const hit = summary?.genreBreakdown.find((x) => x.id === g.id)?.count ?? 0;
              return `<option value="${g.id}" ${state.genreId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}（${hit.toLocaleString('zh-CN')}）</option>`;
            })
            .join('')}
        </select>

        <span class="control-label">作者</span>
        <input
          id="author-filter-input"
          class="facet-input"
          type="text"
          value="${escapeHtml(state.authorFilter)}"
          placeholder="如：李白、苏轼…"
          aria-label="按作者筛选"
        />

        <span class="control-label">多音/跨韵</span>
        <select id="polyphone-select" class="facet-select" aria-label="按多音跨韵字筛选">
          <option value="all" ${state.polyphoneFilter === 'all' ? 'selected' : ''}>全部尾字</option>
          <option value="unique" ${state.polyphoneFilter === 'unique' ? 'selected' : ''}>仅单一韵部字（排除跨韵）</option>
          <option value="polyphone" ${state.polyphoneFilter === 'polyphone' ? 'selected' : ''}>仅多音/跨韵字</option>
        </select>

        ${
          hasActiveFilter
            ? `<button id="clear-filters-btn" type="button" class="clear-filters-btn">重置筛选</button>`
            : ''
        }
      </div>

      ${
        summary && summary.topEndingChars.length > 1
          ? `
        <div class="top-chars-strip">
          <span class="control-label">高频尾字</span>
          ${summary.topEndingChars
            .slice(0, 22)
            .map(
              (item) => `
              <button
                type="button"
                class="top-char-chip"
                data-drill-char="${escapeHtml(item.char)}"
                title="${item.isPolyphone ? `「${item.char}」为多音/跨韵字；` : ''}点击单独检索「${item.char}」"
              >
                <span class="ch">${escapeHtml(item.char)}</span>
                ${item.isPolyphone ? '<span class="poly-dot" title="多音/跨韵字"></span>' : ''}
                <span class="cnt">${item.count.toLocaleString('zh-CN')}</span>
              </button>
            `
            )
            .join('')}
        </div>
      `
          : ''
      }
    </section>
  `;

  const totalMatches = summary?.totalMatches ?? 0;
  const elapsedMs = summary ? summary.elapsedMs.toFixed(1) : '0.0';
  const polyMatches = summary?.polyphoneMatchCount ?? 0;

  const toolbarHtml = `
    <div class="results-toolbar">
      <div class="results-summary">
        <span class="results-count">
          共命中 <strong>${totalMatches.toLocaleString('zh-CN')}</strong> 首
        </span>
        <span class="results-timing">
          ${escapeHtml(getQueryLabel())} · ${GRANULARITY_META[state.granularity].label} · 耗时 ${elapsedMs} ms${
            polyMatches > 0
              ? ` · 其中末字属多音/跨韵者 ${polyMatches.toLocaleString('zh-CN')} 首`
              : ''
          }
        </span>
      </div>

      <div class="export-controls">
        <select id="export-scope-select" class="export-scope-select" aria-label="导出范围">
          <option value="page" ${state.exportScope === 'page' ? 'selected' : ''}>导出当前页（${state.pagePoems.length} 首）</option>
          <option value="500" ${state.exportScope === '500' ? 'selected' : ''}>导出前 500 首</option>
          <option value="2000" ${state.exportScope === '2000' ? 'selected' : ''}>导出前 2,000 首</option>
          <option value="all" ${state.exportScope === 'all' ? 'selected' : ''}>导出全部命中（${totalMatches.toLocaleString('zh-CN')} 首）</option>
        </select>
        <button type="button" class="export-btn" data-export="csv" ${totalMatches === 0 || state.exportStatus ? 'disabled' : ''}>导出 CSV</button>
        <button type="button" class="export-btn" data-export="json" ${totalMatches === 0 || state.exportStatus ? 'disabled' : ''}>导出 JSON</button>
        <button type="button" class="export-btn" data-export="markdown" ${totalMatches === 0 || state.exportStatus ? 'disabled' : ''}>导出 Markdown</button>
      </div>
    </div>
    ${
      state.loadingStatus || state.exportStatus
        ? `<div class="progress-banner"><span>${escapeHtml(state.exportStatus || state.loadingStatus)}</span></div>`
        : ''
    }
  `;

  let bodyHtml = '';
  if (!summary || totalMatches === 0) {
    bodyHtml = `
      <div class="empty-state">
        <h3>未检得符合条件的诗词</h3>
        <p>可尝试更换尾字、放宽朝代/作者筛选，或切换至「句末韵脚」/「任一分句尾」模式扩大范围。</p>
      </div>
    `;
  } else {
    bodyHtml = `
      <main class="poems-grid" aria-label="检索结果列表">
        ${state.pagePoems
          .map((poem) => {
            const activeGroups = poem.endCharProfile.bySystem[state.rhymeSystem];
            const firstGroup = activeGroups[0];
            const isPoly = activeGroups.length > 1;
            const allGroupsTip = activeGroups
              .map((g) => `${g.section}·${g.name}`)
              .join(' / ');
            const rhymeLabel = firstGroup
              ? `${firstGroup.section}·${firstGroup.name}`
              : `${sys.shortName}未收`;
            const highlightedBody = renderHighlightedParagraphs(
              poem.paragraphs,
              summary.targetChars,
              state.granularity
            );

            return `
              <article class="poem-card">
                <div>
                  <div class="poem-head">
                    <div class="poem-title-block">
                      <h2 class="poem-title">${escapeHtml(poem.title)}</h2>
                      <div class="poem-byline">
                        <span class="dynasty-tag">${escapeHtml(poem.dynasty)}</span>
                        <button type="button" class="author-link" data-filter-author="${escapeHtml(poem.author)}" title="点击筛选该作者作品">${escapeHtml(poem.author)}</button>
                        <span>· ${escapeHtml(poem.genre)}</span>
                        <span>· ${escapeHtml(poem.collection)}</span>
                      </div>
                    </div>
                    <div class="end-stamp">
                      <span class="end-char-pill" title="${escapeHtml(allGroupsTip || rhymeLabel)}">
                        <span class="end-ch">${escapeHtml(poem.endChar)}</span>
                        <span>${escapeHtml(firstGroup ? firstGroup.name : '未收')}</span>
                      </span>
                      ${
                        isPoly
                          ? `<span class="poly-mini" title="${escapeHtml(sys.shortName)}跨韵：${escapeHtml(allGroupsTip)}">多音·${activeGroups.length}韵</span>`
                          : ''
                      }
                    </div>
                  </div>
                  <div class="poem-body">${highlightedBody}</div>
                </div>
                <div class="poem-foot">
                  <span class="poem-rhyme-detail" title="${escapeHtml(allGroupsTip)}">
                    末字「${escapeHtml(poem.endChar)}」${poem.endCharProfile.pinyin.length ? `(${escapeHtml(poem.endCharProfile.pinyin.join('/'))}) ` : ''}· ${escapeHtml(allGroupsTip || rhymeLabel)}
                  </span>
                  <button type="button" class="copy-poem-btn" data-copy-id="${poem.id}">复制</button>
                </div>
              </article>
            `;
          })
          .join('')}
      </main>
      ${renderPaginationHtml(totalMatches)}
    `;
  }

  host.innerHTML = facetsHtml + toolbarHtml + bodyHtml;
  bindDynamicEvents();
}

function renderPaginationHtml(totalMatches: number): string {
  const totalPages = Math.max(1, Math.ceil(totalMatches / state.pageSize));
  if (totalPages <= 1) return '';

  const pages: (number | 'ellipsis')[] = [];
  const cur = state.page;
  pages.push(1);
  if (cur > 3) pages.push('ellipsis');
  for (let p = Math.max(2, cur - 1); p <= Math.min(totalPages - 1, cur + 1); p++) {
    pages.push(p);
  }
  if (cur < totalPages - 2) pages.push('ellipsis');
  if (totalPages > 1) pages.push(totalPages);

  return `
    <nav class="pagination" aria-label="分页导航">
      <button type="button" class="page-btn" data-page="${cur - 1}" ${cur <= 1 ? 'disabled' : ''}>上一页</button>
      ${pages
        .map((p) =>
          p === 'ellipsis'
            ? `<span style="padding:0 4px;color:var(--text-muted)">…</span>`
            : `<button type="button" class="page-btn ${p === cur ? 'active' : ''}" data-page="${p}">${p}</button>`
        )
        .join('')}
      <button type="button" class="page-btn" data-page="${cur + 1}" ${cur >= totalPages ? 'disabled' : ''}>下一页</button>
      <span class="page-jump">
        第 <input id="page-jump-input" type="number" min="1" max="${totalPages}" value="${cur}" aria-label="跳转页码" /> / ${totalPages.toLocaleString('zh-CN')} 页
      </span>
      <select id="page-size-select" class="facet-select" aria-label="每页数量">
        ${[24, 48, 96]
          .map((sz) => `<option value="${sz}" ${state.pageSize === sz ? 'selected' : ''}>每页 ${sz} 首</option>`)
          .join('')}
      </select>
    </nav>
  `;
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

function bindShellEvents(): void {
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = state.theme === 'dark' ? '☀ 宣纸浅色' : '☾ 墨砚深色';
  });

  document.getElementById('mode-char')?.addEventListener('click', () => {
    if (state.mode === 'char') return;
    state.mode = 'char';
    renderFullShell();
    void runSearch(true);
  });

  document.getElementById('mode-rhyme')?.addEventListener('click', () => {
    if (state.mode === 'rhyme') return;
    state.mode = 'rhyme';
    // Ensure a valid group in current rhymeSystem is selected
    const sys = engine.getRhymeSystem(state.rhymeSystem);
    if (!state.selectedGroupIds.some((id) => sys.groups.some((g) => g.id === id))) {
      state.selectedGroupIds = [sys.groups[0].id];
    }
    renderFullShell();
    void runSearch(true);
  });

  document.querySelectorAll<HTMLButtonElement>('[data-granularity]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const g = btn.dataset.granularity as MatchGranularity;
      if (state.granularity === g) return;
      state.granularity = g;
      document.querySelectorAll<HTMLButtonElement>('[data-granularity]').forEach((b) => {
        b.classList.toggle('active', b.dataset.granularity === g);
      });
      void runSearch(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-system]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.system as RhymeSystemId;
      if (state.rhymeSystem === sid) return;
      state.rhymeSystem = sid;
      state.selectedSection = 'ALL';
      state.rhymeFilterText = '';
      const sys = engine.getRhymeSystem(sid);
      state.selectedGroupIds = [sys.groups[0].id];
      renderFullShell();
      void runSearch(true);
    });
  });
}

function bindDynamicEvents(): void {
  const host = document.getElementById('dynamic-region');
  if (!host) return;

  host.querySelectorAll<HTMLButtonElement>('[data-dynasty]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.dynasty!;
      state.dynastyId = val === 'ALL' ? null : Number(val);
      void runSearch(true);
    });
  });

  const genreSelect = document.getElementById('genre-select') as HTMLSelectElement | null;
  genreSelect?.addEventListener('change', () => {
    state.genreId = genreSelect.value === 'ALL' ? null : Number(genreSelect.value);
    void runSearch(true);
  });

  const polySelect = document.getElementById('polyphone-select') as HTMLSelectElement | null;
  polySelect?.addEventListener('change', () => {
    state.polyphoneFilter = polySelect.value as PolyphoneFilter;
    void runSearch(true);
  });

  const authorInput = document.getElementById('author-filter-input') as HTMLInputElement | null;
  authorInput?.addEventListener('input', () => {
    const val = authorInput.value;
    state.authorFilter = val;
    window.clearTimeout(authorDebounceTimer);
    authorDebounceTimer = window.setTimeout(() => {
      const pos = authorInput.selectionStart ?? val.length;
      void runSearch(true).then(() => {
        const refreshed = document.getElementById('author-filter-input') as HTMLInputElement | null;
        if (refreshed) {
          refreshed.focus();
          refreshed.setSelectionRange(pos, pos);
        }
      });
    }, 240);
  });

  document.getElementById('clear-filters-btn')?.addEventListener('click', () => {
    state.dynastyId = null;
    state.genreId = null;
    state.authorFilter = '';
    state.polyphoneFilter = 'all';
    void runSearch(true);
  });

  host.querySelectorAll<HTMLButtonElement>('[data-drill-char]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mode = 'char';
      state.charInput = btn.dataset.drillChar!;
      renderFullShell();
      void runSearch(true);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('[data-filter-author]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authorFilter = btn.dataset.filterAuthor!;
      void runSearch(true);
    });
  });

  const exportScopeSel = document.getElementById('export-scope-select') as HTMLSelectElement | null;
  exportScopeSel?.addEventListener('change', () => {
    state.exportScope = exportScopeSel.value as AppState['exportScope'];
  });

  host.querySelectorAll<HTMLButtonElement>('[data-export]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void handleExport(btn.dataset.export as ExportFormat);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('[data-copy-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pid = Number(btn.dataset.copyId);
      const poem = state.pagePoems.find((p) => p.id === pid);
      if (!poem) return;
      const text = `《${poem.title}》\n[${poem.dynasty}] ${poem.author}\n${poem.paragraphs.join('\n')}`;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = '已复制';
        setTimeout(() => {
          btn.textContent = '复制';
        }, 1400);
      } catch {
        btn.textContent = '复制失败';
      }
    });
  });

  host.querySelectorAll<HTMLButtonElement>('[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.page);
      if (Number.isFinite(target) && target >= 1) {
        state.page = target;
        void loadCurrentPage();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
  });

  const jumpInput = document.getElementById('page-jump-input') as HTMLInputElement | null;
  jumpInput?.addEventListener('change', () => {
    const val = Number(jumpInput.value);
    if (Number.isFinite(val) && val >= 1) {
      state.page = Math.floor(val);
      void loadCurrentPage();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  const pageSizeSel = document.getElementById('page-size-select') as HTMLSelectElement | null;
  pageSizeSel?.addEventListener('change', () => {
    state.pageSize = Number(pageSizeSel.value) || 24;
    state.page = 1;
    void loadCurrentPage();
  });
}

// ---------------------------------------------------------------------------
// Bootstrap & Offline Service Worker
// ---------------------------------------------------------------------------

async function bootstrap(): Promise<void> {
  renderBoot();

  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    await engine.init((msg) => {
      state.bootMessage = msg;
      renderBoot();
    });
    state.ready = true;
    renderFullShell();
    await runSearch(true);
  } catch (err) {
    state.bootError = err instanceof Error ? err.message : String(err);
    renderBoot();
  }
}

void bootstrap();
