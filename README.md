# 韵尾 · Shici Yunwei

**纯离线中华古诗词韵部与尾字检索引擎**——收录 **731,521** 首历代诗词（26,615 位作者），内置**平水韵（106 部）、词林正韵（19 部）、广韵（206 韵）、中华新韵（14 韵）**四套韵书，支持毫秒级检索以任意汉字或韵部结尾的全部诗词，并支持多音/跨韵标注与全量导出。

---

## 核心特性

- **100% 纯前端离线架构**：
  - 预编译分片 Gzip 压缩索引（首屏核心索引仅 **3.3 MB**），使用浏览器原生 `DecompressionStream` 按需解压，配合 Service Worker 离线缓存，零后端依赖，可直接部署至 GitHub Pages。
- **73 万+ 全量古诗词语料**：
  - 涵盖《全唐诗》《全宋诗》《全宋词》《元曲》**明代诗词（25.2 万+ 首）**、**清代诗词（13.5 万+ 首）**、《诗经》《楚辞》《花间集》《南唐二主词》《曹操诗集》《纳兰性德词集》，结合经典选本（唐诗三百首、宋词三百首）与流传度排序，名篇优先呈现，全量无遗漏。
- **四套权威韵书一键切换**：
  | 韵书 | 规模 | 适用场景 |
  | --- | --- | --- |
  | **平水韵** | 106 部（补全上声「三讲」） | 唐宋明清近体诗（绝句、律诗） |
  | **词林正韵** | 19 部（33 平/仄/入韵目） | 宋词及明清历代词作 |
  | **广韵** | 206 韵（源自韵典网 `ytenx` 25,333 字表） | 中古音韵考据、初唐及六朝诗 |
  | **中华新韵** | 14 韵（分平仄，据拼音表补全生僻字） | 现代普通话读音押韵 |
- **三种精确匹配粒度**：
  - **整首末字**：严格匹配整首诗词最后一个汉字；
  - **句末韵脚**：匹配全篇句末（`。！？` 处及首句入韵位）；
  - **任一分句尾**：匹配任意分句末尾（含逗号等断句处）。
- **繁简互通与多音/跨韵标注**：
  - 支持简体或繁体输入（如 `风` / `風` 自动归并），自动识别并在字表与诗卡中醒目标注多音/跨韵字，支持一键筛选「仅单一韵部字」或「仅多音/跨韵字」。
- **多维筛选与全量导出**：
  - 支持按朝代、体裁、作者、高频尾字二次下钻筛选；
  - 支持将当前页、前 500/2,000 首或**全部命中结果**一键导出为 **CSV（带 UTF-8 BOM，Excel 直开不乱码）/ JSON / Markdown**。
- **宣纸浅色 / 墨砚深色双主题**：自动适配系统深浅色模式并支持手动切换。

---

## 快速运行与构建

```bash
npm install
npm test        # 运行基于真实 73 万首离线分片索引的单元测试
npm run dev     # 本地启动开发预览
npm run build   # 编译静态产物至 dist/
```

### 重新编译上游数据（可选）

所有索引构建仅依赖 Python 3.10+ 标准库，无需额外第三方包：

```bash
./data-pipeline/download_sources.sh .raw-data
python3 data-pipeline/build_index.py --raw-dir .raw-data --out-dir public/data
```

### 部署到 GitHub Pages

仓库已内置 [`.github/workflows/deploy-pages.yml`](./.github/workflows/deploy-pages.yml)。在 GitHub 仓库的 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions** 即可自动构建并发布在线版。

---

## 致谢与数据来源

- 古诗词语料（唐宋元先秦等）：[chinese-poetry/chinese-poetry](https://github.com/chinese-poetry/chinese-poetry)
- 明清诗词语料：[Werneror/Poetry](https://github.com/Werneror/Poetry)
- 《广韵》206 韵数据：[BYVoid/ytenx](https://github.com/BYVoid/ytenx)
- 《平水韵》《词林正韵》《中华新韵》基础字表：[charlesix59/chinese_word_rhyme](https://github.com/charlesix59/chinese_word_rhyme)
- 繁简字词转换字典：[BYVoid/OpenCC](https://github.com/BYVoid/OpenCC)
- 汉字拼音与多音字数据：[mozillazg/pinyin-data](https://github.com/mozillazg/pinyin-data)
