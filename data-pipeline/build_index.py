#!/usr/bin/env python3
"""Compile classical Chinese poetry corpora & 4 rhyme books into an offline sharded web index.

Outputs into `--out-dir` (default: `public/data`):
  - manifest.json          Metadata, stats, collection/dynasty/genre catalogs
  - rhymes.json.gz         4 rhyme books (平水韵 106 / 词林正韵 19 / 广韵 206 / 中华新韵 14) + T2S + pinyin
  - authors.json.gz        Author name string table
  - chars.json.gz          Indexed ending-character string table
  - meta.bin.gz            Columnar per-poem metadata (dynasty, collection, genre, authorId, endCharId)
  - end_index.bin.gz       Delta-varint inverted index: charId -> poemIds (整首末字)
  - rhyme_index.bin.gz     Delta-varint inverted index: charId -> poemIds (句末韵脚)
  - clause_index.bin.gz    Delta-varint inverted index: charId -> poemIds (任一分句尾)
  - poems/b_XXX.json.gz    Sharded poem texts (sorted by classic/popularity rank descending)

Zero external Python dependencies (Python 3.10+ stdlib only).
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import math
import re
import struct
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# CJK & Punctuation helpers
# ---------------------------------------------------------------------------

def is_cjk(ch: str) -> bool:
    cp = ord(ch)
    return (
        (0x4E00 <= cp <= 0x9FFF)
        or (0x3400 <= cp <= 0x4DBF)
        or (0x20000 <= cp <= 0x2CEAF)
        or (0xF900 <= cp <= 0xFAFF)
    )


BRACKET_NOTE_RE = re.compile(r"（[^）]{0,80}）|\([^)]{0,80}\)|【[^】]{0,80}】|\[[^\]]{0,80}\]")
SENTENCE_SPLIT_RE = re.compile(r"[。！？!?；;]+")
CLAUSE_SPLIT_RE = re.compile(r"[，,、。！？!?；;：:]+")

# Historical dry-context characters where 乾 -> 干 is valid; elsewhere keep 乾
DRY_QIAN_CONTEXT = set("旱燥枯净粮湿脆涸鱼肉果菜草柴贝淨糧濕魚貝")


# ---------------------------------------------------------------------------
# OpenCC T2S Converter (stdlib only, using BYVoid/OpenCC dictionaries)
# ---------------------------------------------------------------------------

class SimpleT2S:
    def __init__(self, opencc_dict_dir: Path) -> None:
        self.char_map: dict[str, str] = {}
        self.phrase_map: dict[str, str] = {}
        self.max_phrase_len = 1

        ts_chars = opencc_dict_dir / "TSCharacters.txt"
        for line in ts_chars.read_text(encoding="utf-8").splitlines():
            if not line or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            src = parts[0].strip()
            dst = parts[1].strip().split()[0]
            if len(src) == 1 and len(dst) == 1 and src != dst:
                # Avoid converting BMP char into Ext-B tofu
                if ord(src) <= 0xFFFF and ord(dst) > 0xFFFF:
                    continue
                self.char_map[src] = dst

        ts_phrases = opencc_dict_dir / "TSPhrases.txt"
        if ts_phrases.exists():
            for line in ts_phrases.read_text(encoding="utf-8").splitlines():
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                src = parts[0].strip()
                dst = parts[1].strip().split()[0]
                if 2 <= len(src) <= 8:
                    self.phrase_map[src] = dst
                    if len(src) > self.max_phrase_len:
                        self.max_phrase_len = len(src)

        # Classical poetry overrides where OpenCC default is ambiguous
        self.char_map.pop("乾", None)  # Handle 乾 contextually

    def convert_char(self, ch: str) -> str:
        return self.char_map.get(ch, ch)

    def convert(self, text: str) -> str:
        if not text:
            return ""
        out: list[str] = []
        n = len(text)
        i = 0
        while i < n:
            matched = False
            max_l = min(self.max_phrase_len, n - i)
            for l in range(max_l, 1, -1):
                sub = text[i : i + l]
                rep = self.phrase_map.get(sub)
                if rep is not None:
                    out.append(rep)
                    i += l
                    matched = True
                    break
            if not matched:
                ch = text[i]
                if ch == "乾":
                    left = text[i - 1] if i > 0 else ""
                    right = text[i + 1] if i + 1 < n else ""
                    if left in DRY_QIAN_CONTEXT or right in DRY_QIAN_CONTEXT:
                        out.append("干")
                    else:
                        out.append("乾")
                else:
                    out.append(self.char_map.get(ch, ch))
                i += 1
        return "".join(out)


# ---------------------------------------------------------------------------
# Pinyin & 中华新韵 helpers
# ---------------------------------------------------------------------------

TONE_MARK_MAP = {
    "ā": ("a", 1), "á": ("a", 2), "ǎ": ("a", 3), "à": ("a", 4),
    "ē": ("e", 1), "é": ("e", 2), "ě": ("e", 3), "è": ("e", 4),
    "ī": ("i", 1), "í": ("i", 2), "ǐ": ("i", 3), "ì": ("i", 4),
    "ō": ("o", 1), "ó": ("o", 2), "ǒ": ("o", 3), "ò": ("o", 4),
    "ū": ("u", 1), "ú": ("u", 2), "ǔ": ("u", 3), "ù": ("u", 4),
    "ǖ": ("v", 1), "ǘ": ("v", 2), "ǚ": ("v", 3), "ǜ": ("v", 4),
    "ü": ("v", 0), "ń": ("n", 2), "ň": ("n", 3), "ǹ": ("n", 4),
    "ḿ": ("m", 2),
}

INITIALS = [
    "zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l",
    "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w",
]

# Standard 中华新韵 14 rhyme mapping from Mandarin final (after normalizing y/w/j/q/x)
XINYUN_FINAL_TO_GROUP: dict[str, str] = {
    # 一麻
    "a": "一麻", "ia": "一麻", "ua": "一麻",
    # 二波
    "o": "二波", "e": "二波", "uo": "二波",
    # 三皆
    "ie": "三皆", "ve": "三皆", "ue": "三皆",
    # 四开
    "ai": "四开", "uai": "四开",
    # 五微
    "ei": "五微", "ui": "五微", "uei": "五微",
    # 六豪
    "ao": "六豪", "iao": "六豪",
    # 七尤
    "ou": "七尤", "iu": "七尤", "iou": "七尤",
    # 八寒
    "an": "八寒", "ian": "八寒", "uan": "八寒", "van": "八寒",
    # 九文
    "en": "九文", "in": "九文", "un": "九文", "uen": "九文", "vn": "九文",
    # 十唐
    "ang": "十唐", "iang": "十唐", "uang": "十唐",
    # 十一庚
    "eng": "十一庚", "ing": "十一庚", "ong": "十一庚", "iong": "十一庚", "ueng": "十一庚",
    # 十二齐
    "i": "十二齐", "er": "十二齐", "v": "十二齐",
    # 十三支 (zhi/chi/shi/ri/zi/ci/si)
    "-i": "十三支",
    # 十四姑
    "u": "十四姑",
}

ZHI_INITIALS = {"zh", "ch", "sh", "r", "z", "c", "s"}


def strip_pinyin_tone(py: str) -> tuple[str, int]:
    tone = 0
    chars: list[str] = []
    for ch in py.lower():
        if ch in TONE_MARK_MAP:
            base, t = TONE_MARK_MAP[ch]
            chars.append(base)
            if t:
                tone = t
        elif "a" <= ch <= "z":
            chars.append(ch)
    return "".join(chars), tone


def pinyin_to_xinyun(py: str) -> tuple[str | None, int]:
    plain, tone = strip_pinyin_tone(py)
    if not plain:
        return None, 0
    if plain == "er":
        return "十二齐", tone
    if plain in ("zhi", "chi", "shi", "ri", "zi", "ci", "si"):
        return "十三支", tone
    if plain in ("yu", "yue", "yuan", "yun"):
        mapping = {"yu": "十二齐", "yue": "三皆", "yuan": "八寒", "yun": "九文"}
        return mapping[plain], tone
    if plain == "wu":
        return "十四姑", tone
    if plain == "yi":
        return "十二齐", tone
    if plain == "yin":
        return "九文", tone
    if plain == "ying":
        return "十一庚", tone
    if plain == "yong":
        return "十一庚", tone

    initial = ""
    for ini in INITIALS:
        if plain.startswith(ini):
            initial = ini
            break
    final = plain[len(initial):]

    if initial == "y":
        if not final:
            final = "i"
        elif final.startswith("u"):
            final = "v" + final[1:]
        elif not final.startswith("i"):
            final = "i" + final
    elif initial == "w":
        if not final:
            final = "u"
        elif not final.startswith("u"):
            final = "u" + final
    elif initial in ("j", "q", "x") and final.startswith("u"):
        final = "v" + final[1:]

    if initial in ZHI_INITIALS and final == "i":
        final = "-i"

    return XINYUN_FINAL_TO_GROUP.get(final), tone


def load_pinyin_table(raw_dir: Path, t2s: SimpleT2S) -> dict[str, list[str]]:
    py_file = raw_dir / "pinyin-data" / "pinyin.txt"
    table: dict[str, list[str]] = {}
    for line in py_file.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        code_part, rest = line.split(":", 1)
        cp = int(code_part.strip().replace("U+", ""), 16)
        ch = chr(cp)
        readings_str = rest.split("#", 1)[0].strip()
        readings = [r.strip() for r in readings_str.split(",") if r.strip()]
        if readings:
            table[ch] = readings
    # Ensure canonical simplified chars inherit readings if missing
    for trad, simp in t2s.char_map.items():
        if trad in table and simp not in table:
            table[simp] = list(table[trad])
    return table


# ---------------------------------------------------------------------------
# Rhyme Book Builders (4 Authoritative Systems)
# ---------------------------------------------------------------------------

CILIN_SUBTITLES = {
    "第一部": "东冬",
    "第二部": "江阳",
    "第三部": "支微齐灰",
    "第四部": "鱼虞",
    "第五部": "佳灰半",
    "第六部": "真文元寒删先",
    "第七部": "元寒删先",
    "第八部": "萧肴豪",
    "第九部": "歌",
    "第十部": "麻",
    "第十一部": "庚青蒸",
    "第十二部": "尤",
    "第十三部": "侵",
    "第十四部": "覃盐咸",
    "第十五部": "屋沃",
    "第十六部": "觉药",
    "第十七部": "质陌锡职缉",
    "第十八部": "物月曷黠屑叶",
    "第十九部": "合洽",
}

XINYUN_SUBTITLES = {
    "一麻": "a / ia / ua",
    "二波": "o / e / uo",
    "三皆": "ie / üe",
    "四开": "ai / uai",
    "五微": "ei / ui",
    "六豪": "ao / iao",
    "七尤": "ou / iu",
    "八寒": "an / ian / uan / üan",
    "九文": "en / in / un / ün",
    "十唐": "ang / iang / uang",
    "十一庚": "eng / ing / ong / iong",
    "十二齐": "i / er / ü",
    "十三支": "-i (知蚩诗日资雌思)",
    "十四姑": "u",
}

CN_NUM_PREFIX = [
    "", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
    "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
    "二十一", "二十二", "二十三", "二十四", "二十五", "二十六", "二十七", "二十八", "二十九", "三十",
    "三十一", "三十二", "三十三", "三十四", "三十五", "三十六", "三十七", "三十八", "三十九", "四十",
    "四十一", "四十二", "四十三", "四十四", "四十五", "四十六", "四十七", "四十八", "四十九", "五十",
    "五十一", "五十二", "五十三", "五十四", "五十五", "五十六", "五十七", "五十八", "五十九", "六十",
]


def dedupe_chars(chars: list[str], t2s: SimpleT2S) -> str:
    seen: set[str] = set()
    out: list[str] = []
    for ch in chars:
        ch = ch.strip()
        if not ch or len(ch) != 1 or not is_cjk(ch):
            continue
        sc = t2s.convert_char(ch)
        if sc not in seen:
            seen.add(sc)
            out.append(sc)
    return "".join(out)


def build_guangyun(raw_dir: Path, t2s: SimpleT2S) -> tuple[dict[str, Any], dict[str, list[str]]]:
    ky = raw_dir / "ytenx" / "ytenx" / "sync" / "kyonh"

    # 1. Load 206 rhyme order
    miuk_order: list[tuple[str, str, int]] = []
    for line in (ky / "KuangxYonhMiukTshiih.txt").read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        p = line.split()
        miuk_order.append((p[0], p[1], int(p[2])))

    # 2. Load YonhMiuk normalization (269 -> 206)
    ym_norm: dict[str, str] = {}
    for line in (ky / "YonhMiuk.txt").read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        p = line.split()
        ym_norm[p[0]] = p[3]

    # 3. Load SieuxYonh -> normalized 韵目
    sieux_to_miuk: dict[str, str] = {}
    for line in (ky / "SieuxYonh.txt").read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        p = line.split()
        raw_m = p[4]
        sieux_to_miuk[p[0]] = ym_norm.get(raw_m, raw_m)

    # 4. Load Dzih -> 韵目
    miuk_chars: dict[str, list[str]] = defaultdict(list)
    for line in (ky / "Dzih.txt").read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        p = line.split()
        ch = p[0]
        sid = p[1]
        m = sieux_to_miuk.get(sid)
        if m:
            miuk_chars[m].append(ch)

    section_name_map = {
        "上平": "上平声",
        "下平": "下平声",
        "上": "上声",
        "去": "去声",
        "入": "入声",
    }
    section_tone_map = {
        "上平": "平",
        "下平": "平",
        "上": "仄",
        "去": "仄",
        "入": "入",
    }

    groups = []
    for idx, (miuk, raw_sec, num) in enumerate(miuk_order):
        sec = section_name_map.get(raw_sec, raw_sec)
        tone = section_tone_map.get(raw_sec, "仄")
        prefix = CN_NUM_PREFIX[num] if num < len(CN_NUM_PREFIX) else str(num)
        simp_miuk = t2s.convert_char(miuk)
        display_name = f"{prefix}{simp_miuk}" if simp_miuk == miuk else f"{prefix}{simp_miuk}（{miuk}）"
        chars_str = dedupe_chars(miuk_chars[miuk], t2s)
        groups.append({
            "id": f"gy_{idx:03d}",
            "name": display_name,
            "shortName": f"{prefix}{simp_miuk}",
            "section": sec,
            "tone": tone,
            "subtitle": f"{sec}第{num}韵",
            "chars": chars_str,
        })

    system = {
        "id": "guangyun",
        "name": "广韵（206韵）",
        "shortName": "广韵",
        "description": "北宋官修《大宋重修广韵》，分上平、下平、上、去、入五卷共 206 韵，保留中古音系最精细的韵部划分。",
        "sections": ["上平声", "下平声", "上声", "去声", "入声"],
        "groups": groups,
    }
    return system, miuk_chars


def build_pingshui(raw_dir: Path, t2s: SimpleT2S, guangyun_miuk_chars: dict[str, list[str]]) -> dict[str, Any]:
    ps_raw = json.loads(
        (raw_dir / "chinese_word_rhyme" / "data" / "Pingshui_Rhyme.json").read_text(encoding="utf-8")
    )

    # Restore missing 上声部「三讲」 from 广韵「講」韵 (exact 1:1 correspondence in 平水韵)
    shang_items = list(ps_raw["上声部"].items())
    has_sanjiang = any(k == "三讲" for k, _ in shang_items)
    if not has_sanjiang:
        jiang_chars = [t2s.convert_char(c) for c in guangyun_miuk_chars.get("講", [])]
        # Insert right after 二肿
        restored: dict[str, list[str]] = {}
        for k, v in shang_items:
            restored[k] = v
            if k == "二肿":
                restored["三讲"] = jiang_chars
        ps_raw["上声部"] = restored

    section_order = [
        ("上平声部", "上平声", "平"),
        ("下平声部", "下平声", "平"),
        ("上声部", "上声", "仄"),
        ("去声部", "去声", "仄"),
        ("入声部", "入声", "入"),
    ]

    groups = []
    idx = 0
    for raw_sec, sec_label, tone in section_order:
        for gname, glist in ps_raw[raw_sec].items():
            chars_str = dedupe_chars(glist, t2s)
            groups.append({
                "id": f"ps_{idx:03d}",
                "name": gname,
                "shortName": gname,
                "section": sec_label,
                "tone": tone,
                "subtitle": f"{sec_label}",
                "chars": chars_str,
            })
            idx += 1

    assert len(groups) == 106, f"Expected 106 Pingshui groups, got {len(groups)}"
    return {
        "id": "pingshui",
        "name": "平水韵（106部）",
        "shortName": "平水韵",
        "description": "唐宋以来近体诗最通用的标准韵书，分上平 15、下平 15、上声 29、去声 30、入声 17，共 106 韵部。",
        "sections": ["上平声", "下平声", "上声", "去声", "入声"],
        "groups": groups,
    }


def build_cilin(raw_dir: Path, t2s: SimpleT2S) -> dict[str, Any]:
    cl_raw = json.loads(
        (raw_dir / "chinese_word_rhyme" / "data" / "Cilin_Rhyme.json").read_text(encoding="utf-8")
    )
    groups = []
    idx = 0
    for part_name, sub_dict in cl_raw.items():
        sub_label = CILIN_SUBTITLES.get(part_name, "")
        for tone_key in ("平声", "仄声", "入声"):
            if tone_key not in sub_dict:
                continue
            tone_short = "平" if tone_key == "平声" else ("入" if tone_key == "入声" else "仄")
            chars_str = dedupe_chars(sub_dict[tone_key], t2s)
            groups.append({
                "id": f"cl_{idx:02d}",
                "name": f"{part_name}·{tone_key}",
                "shortName": f"{part_name}（{sub_label}）{tone_short}",
                "section": tone_key,
                "tone": tone_short,
                "subtitle": f"{sub_label} · {tone_key}" if sub_label else tone_key,
                "chars": chars_str,
            })
            idx += 1

    return {
        "id": "cilin",
        "name": "词林正韵（19部）",
        "shortName": "词林正韵",
        "description": "清代戈载辑录的填词专用韵书，合平水韵为 19 部（1–14 部各分平仄，15–19 部为入声，共 33 韵目）。",
        "sections": ["平声", "仄声", "入声"],
        "groups": groups,
    }


def build_xinyun(
    raw_dir: Path,
    t2s: SimpleT2S,
    pinyin_table: dict[str, list[str]],
    corpus_chars: set[str],
) -> dict[str, Any]:
    xy_raw = json.loads(
        (raw_dir / "chinese_word_rhyme" / "data" / "Xinyun_Rhyme_FourRhyme_Edition.json").read_text(
            encoding="utf-8"
        )
    )

    # Collect per (group_name, tone_section) sets
    buckets: dict[tuple[str, str], list[str]] = defaultdict(list)
    bucket_sets: dict[tuple[str, str], set[str]] = defaultdict(set)

    group_names = list(xy_raw.keys())
    for gname, tone_dict in xy_raw.items():
        for tkey, chars in tone_dict.items():
            sec = "平声" if tkey in ("阴平", "阳平") else "仄声"
            for ch in chars:
                sc = t2s.convert_char(ch.strip())
                if len(sc) == 1 and is_cjk(sc) and sc not in bucket_sets[(gname, sec)]:
                    bucket_sets[(gname, sec)].add(sc)
                    buckets[(gname, sec)].append(sc)

    # Supplement corpus chars not covered by base Xinyun file using mozillazg/pinyin-data
    for ch in sorted(corpus_chars):
        readings = pinyin_table.get(ch)
        if not readings:
            continue
        for py in readings:
            gname, tone = pinyin_to_xinyun(py)
            if not gname:
                continue
            sec = "平声" if tone in (1, 2) else "仄声"
            if ch not in bucket_sets[(gname, sec)]:
                bucket_sets[(gname, sec)].add(ch)
                buckets[(gname, sec)].append(ch)

    groups = []
    idx = 0
    for gname in group_names:
        sub = XINYUN_SUBTITLES.get(gname, "")
        for sec, tone_short in (("平声", "平"), ("仄声", "仄")):
            chars_str = "".join(buckets[(gname, sec)])
            groups.append({
                "id": f"xy_{idx:02d}",
                "name": f"{gname}·{sec}",
                "shortName": f"{gname}{tone_short}",
                "section": sec,
                "tone": tone_short,
                "subtitle": f"{sub}（{sec}）",
                "chars": chars_str,
            })
            idx += 1

    return {
        "id": "xinyun",
        "name": "中华新韵（14韵）",
        "shortName": "中华新韵",
        "description": "以现代汉语普通话读音为准的十四韵部（分平声阴/阳平、仄声上/去声，并据现代拼音数据补全生僻字）。",
        "sections": ["平声", "仄声"],
        "groups": groups,
    }


# ---------------------------------------------------------------------------
# Poetry Corpus Loader & Classifier
# ---------------------------------------------------------------------------

DYNASTIES = [
    "先秦", "汉魏", "唐", "五代", "宋", "元", "明", "清",
]
DYNASTY_TO_ID = {d: i for i, d in enumerate(DYNASTIES)}

COLLECTIONS = [
    "诗经", "楚辞", "曹操诗集", "全唐诗", "花间集", "南唐二主词",
    "全宋诗", "全宋词", "元曲", "明诗词", "纳兰性德词集", "清诗词",
]
COLLECTION_TO_ID = {c: i for i, c in enumerate(COLLECTIONS)}

GENRES = [
    "五言绝句", "七言绝句", "五言律诗", "七言律诗",
    "五言古诗", "七言古诗", "词", "曲", "诗经楚辞", "其他诗体",
]
GENRE_TO_ID = {g: i for i, g in enumerate(GENRES)}

TRAILING_PUNCT_AND_SPACE = set(" \t\r\n。！？!?；;，,、：:”’」』》〉）】)]\"'…—–-")
SENTENCE_KEEP_SPLIT_RE = re.compile(r"([^。！？；]+[。！？；]+[”’」』》）】\)]*)")


def clean_line_for_chars(line: str) -> str:
    s = BRACKET_NOTE_RE.sub("", line)
    return s.strip()


def extract_last_cjk(text: str) -> str | None:
    i = len(text) - 1
    while i >= 0 and text[i] in TRAILING_PUNCT_AND_SPACE:
        i -= 1
    if i < 0:
        return None
    if text[i] == "□":
        return None
    if is_cjk(text[i]):
        return text[i]
    for j in range(i - 1, -1, -1):
        if text[j] == "□":
            return None
        if is_cjk(text[j]):
            return text[j]
    return None


def split_content_to_paragraphs(content: str) -> list[str]:
    text = content.strip()
    if not text:
        return []
    parts: list[str] = []
    for raw_line in text.splitlines():
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        pos = 0
        for m in SENTENCE_KEEP_SPLIT_RE.finditer(raw_line):
            seg = m.group(0).strip()
            if seg:
                parts.append(seg)
            pos = m.end()
        tail = raw_line[pos:].strip()
        if tail:
            parts.append(tail)
    return parts


def classify_shi_genre(paragraphs: list[str]) -> int:
    # Flatten clauses by punctuation to check regular 5/7-char structure
    clauses: list[str] = []
    for p in paragraphs:
        cleaned = clean_line_for_chars(p)
        for seg in CLAUSE_SPLIT_RE.split(cleaned):
            cjk_only = [c for c in seg if is_cjk(c)]
            if cjk_only:
                clauses.append("".join(cjk_only))
    if not clauses:
        return GENRE_TO_ID["其他诗体"]
    lengths = [len(c) for c in clauses]
    if all(l == 5 for l in lengths):
        if len(clauses) == 4:
            return GENRE_TO_ID["五言绝句"]
        if len(clauses) == 8:
            return GENRE_TO_ID["五言律诗"]
        return GENRE_TO_ID["五言古诗"]
    if all(l == 7 for l in lengths):
        if len(clauses) == 4:
            return GENRE_TO_ID["七言绝句"]
        if len(clauses) == 8:
            return GENRE_TO_ID["七言律诗"]
        return GENRE_TO_ID["七言古诗"]
    return GENRE_TO_ID["其他诗体"]


def load_rank_scores(cp_dir: Path, t2s: SimpleT2S) -> dict[tuple[str, str], float]:
    scores: dict[tuple[str, str], float] = {}
    rank_root = cp_dir / "rank"
    for sub in ("poet", "ci"):
        d = rank_root / sub
        if not d.exists():
            continue
        for fp in d.glob("*.json"):
            try:
                rows = json.loads(fp.read_text(encoding="utf-8"))
            except Exception:
                continue
            for r in rows:
                author = t2s.convert(str(r.get("author", "")).strip())
                title = t2s.convert(str(r.get("title") or r.get("rhythmic") or "").strip())
                if not author or not title:
                    continue
                baidu = int(r.get("baidu") or 0)
                google = int(r.get("google") or 0)
                bing = int(r.get("bing") or 0)
                val = math.log1p(baidu + google * 0.5 + bing * 0.5)
                key = (author, title)
                if val > scores.get(key, 0.0):
                    scores[key] = val
    return scores


def load_classic_boost_set(cp_dir: Path, t2s: SimpleT2S) -> set[tuple[str, str]]:
    boost: set[tuple[str, str]] = set()
    for rel in ("全唐诗/唐诗三百首.json", "宋词/宋词三百首.json"):
        fp = cp_dir / rel
        if not fp.exists():
            continue
        try:
            rows = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        for r in rows:
            author = t2s.convert(str(r.get("author", "")).strip())
            title = t2s.convert(str(r.get("title") or r.get("rhythmic") or "").strip())
            if author and title:
                boost.add((author, title))
    return boost


FAMOUS_AUTHORS = {
    "李白", "杜甫", "白居易", "王维", "孟浩然", "李商隐", "杜牧", "王昌龄",
    "刘禹锡", "柳宗元", "韩愈", "岑参", "高适", "王之涣", "贺知章", "张九龄",
    "韦应物", "李贺", "元稹", "贾岛", "温庭筠", "李煜", "苏轼", "辛弃疾",
    "陆游", "欧阳修", "王安石", "黄庭坚", "李清照", "柳永", "晏殊", "晏几道",
    "秦观", "周邦彦", "姜夔", "杨万里", "范成大", "梅尧臣", "曾巩", "朱熹",
    "文天祥", "岳飞", "屈原", "曹操", "关汉卿", "马致远", "白朴", "张养浩",
    # 明清代表诗词人
    "高启", "刘基", "于谦", "杨慎", "唐寅", "文徵明", "王守仁", "汤显祖",
    "袁宏道", "戚继光", "陈子龙", "夏完淳", "张煌言", "归有光", "李攀龙",
    "王世贞", "徐渭", "李贽", "张岱", "黄宗羲", "钱谦益", "吴伟业", "顾炎武",
    "王夫之", "屈大均", "纳兰性德", "陈维崧", "朱彝尊", "王士祯", "查慎行",
    "郑燮", "袁枚", "赵翼", "黄景仁", "龚自珍", "林则徐", "黄遵宪", "谭嗣同",
    "秋瑾", "康有为", "梁启超", "王国维", "丘逢甲", "陈三立",
}

# Cipai names that frequently take regular 5/7-char or near-regular meters
KNOWN_REGULAR_CIPAI = {
    "竹枝", "杨柳枝", "浪淘沙", "浪淘沙令", "清平调", "生查子", "玉楼春",
    "浣溪沙", "摊破浣溪沙", "瑞鹧鸪", "采莲子", "抛球乐", "南歌子", "苍梧谣",
    "十六字令", "调笑令", "忆江南", "如梦令", "长相思", "相见欢", "捣练子",
    "渔歌子", "点绛唇", "菩萨蛮", "卜算子", "减字木兰花", "诉衷情", "清平乐",
    "西江月", "鹧鸪天", "临江仙", "蝶恋花", "苏幕遮", "渔家傲", "江城子",
    "满江红", "水调歌头", "念奴娇", "沁园春", "贺新郎", "金缕曲", "摸鱼儿",
    "永遇乐", "水龙吟", "齐天乐", "桂枝香", "满庭芳", "望海潮", "雨霖铃",
    "八声甘州", "声声慢", "青玉案", "踏莎行", "鹊桥仙", "一剪梅", "醉花阴",
    "虞美人", "采桑子", "木兰花", "木兰花令", "木兰花慢", "破阵子", "南乡子",
    "定风波", "行香子", "醉落魄", "画堂春", "阮郎归", "眼儿媚", "朝中措",
    "柳梢青", "太常引", "桃源忆故人", "更漏子", "酒泉子", "谒金门", "忆秦娥",
    "好事近", "少年游", "小重山", "醉太平", "霜天晓角", "唐多令", "最高楼",
    "洞仙歌", "高阳台", "百字令", "风入松", "祝英台近", "暗香", "疏影",
    "扬州慢", "凤凰台上忆吹箫", "烛影摇红", "汉宫春", "解语花", "琐窗寒",
    "渡江云", "兰陵王", "六丑", "石州慢", "喜迁莺", "意难忘", "惜分飞",
    "凤栖梧", "罗敷媚", "八声甘州", "河满子", "天净沙", "忆王孙", "南柯子",
}

# Short (2-char) cipai names that collide heavily with regular Shi titles
AMBIGUOUS_SHORT_CIPAI = {
    "九日", "出塞", "入塞", "南浦", "子夜", "寻梅", "凯歌", "别怨", "古记",
    "合欢", "不见", "大有", "垂阳", "催雪", "孤鸾", "天香", "塞姑", "多丽",
    "佳色", "大椿", "夏州", "寒姑", "宣情", "个侬", "乐正", "乐世", "丁儿",
}

CIPAI_SEP_RE = re.compile(r"[·・\s（(]")


def load_cipai_set(werneror_dir: Path, t2s: SimpleT2S) -> set[str]:
    cipai: set[str] = set(KNOWN_REGULAR_CIPAI)
    fp = werneror_dir / "cipai_2.txt"
    if fp.exists():
        for line in fp.read_text(encoding="utf-8").splitlines():
            name = t2s.convert(line.strip())
            if len(name) >= 2:
                cipai.add(name)
    return cipai


def detect_werneror_ci(
    title: str,
    paragraphs: list[str],
    cipai_set: set[str],
) -> tuple[bool, str]:
    t = title.strip()
    if not t:
        return False, ""
    has_dot = "·" in t or "・" in t
    m = CIPAI_SEP_RE.search(t)
    prefix = t[: m.start()].strip() if m else t
    if not prefix or prefix not in cipai_set:
        return False, ""

    if has_dot and (len(prefix) >= 3 or prefix not in AMBIGUOUS_SHORT_CIPAI):
        return True, prefix

    if prefix in KNOWN_REGULAR_CIPAI and (
        t == prefix or t.startswith(prefix + " ") or t.startswith(prefix + "（") or t.startswith(prefix + "(")
    ):
        return True, prefix

    shi_genre = classify_shi_genre(paragraphs)
    if shi_genre == GENRE_TO_ID["其他诗体"] and (
        len(prefix) >= 3 or (len(prefix) == 2 and prefix not in AMBIGUOUS_SHORT_CIPAI)
    ):
        return True, prefix

    return False, ""


def load_all_poems(
    raw_dir: Path,
    t2s: SimpleT2S,
    rank_scores: dict[tuple[str, str], float],
    classic_set: set[tuple[str, str]],
) -> list[dict[str, Any]]:
    cp_dir = raw_dir / "chinese-poetry"
    poems: list[dict[str, Any]] = []
    seen_sig: set[str] = set()

    def add_poem(
        title: str,
        author: str,
        paragraphs: list[str],
        dynasty: str,
        collection: str,
        genre_id: int | None,
        convert_t2s: bool,
        base_boost: float = 0.0,
        rhythmic: str = "",
    ) -> None:
        if not paragraphs:
            return
        if convert_t2s:
            title = t2s.convert(title)
            author = t2s.convert(author)
            paragraphs = [t2s.convert(p) for p in paragraphs if p and p.strip()]
            if rhythmic:
                rhythmic = t2s.convert(rhythmic)
        else:
            paragraphs = [p.strip() for p in paragraphs if p and p.strip()]

        if not paragraphs:
            return
        title = title.strip() or rhythmic.strip() or "无题"
        author = author.strip() or "佚名"

        # Find valid poem ending char
        cleaned_paras = [clean_line_for_chars(p) for p in paragraphs]
        end_char: str | None = None
        for cp in reversed(cleaned_paras):
            end_char = extract_last_cjk(cp)
            if end_char:
                break
        if not end_char:
            return

        # Deduplicate using compact content signature
        sig_body = "".join(c for c in "".join(cleaned_paras) if is_cjk(c))
        if len(sig_body) < 4:
            return
        sig = f"{author}|{sig_body[:40]}|{sig_body[-12:]}"
        if sig in seen_sig:
            return
        seen_sig.add(sig)

        if genre_id is None:
            genre_id = classify_shi_genre(paragraphs)

        score = base_boost + rank_scores.get((author, title), 0.0)
        if (author, title) in classic_set:
            score += 40.0
        if author in FAMOUS_AUTHORS:
            score += 12.0

        poems.append({
            "title": title,
            "author": author,
            "paragraphs": paragraphs,
            "rhythmic": rhythmic,
            "dynasty_id": DYNASTY_TO_ID[dynasty],
            "collection_id": COLLECTION_TO_ID[collection],
            "genre_id": genre_id,
            "end_char": end_char,
            "score": score,
        })

    # 1. 诗经
    for r in json.loads((cp_dir / "诗经/shijing.json").read_text(encoding="utf-8")):
        sec = f"{r.get('chapter', '')}·{r.get('section', '')}".strip("·")
        add_poem(
            r.get("title", ""), "诗经", r.get("content", []),
            "先秦", "诗经", GENRE_TO_ID["诗经楚辞"], convert_t2s=False,
            base_boost=32.0, rhythmic=sec,
        )

    # 2. 楚辞
    for r in json.loads((cp_dir / "楚辞/chuci.json").read_text(encoding="utf-8")):
        add_poem(
            r.get("title", ""), r.get("author", "屈原"), r.get("content", []),
            "先秦", "楚辞", GENRE_TO_ID["诗经楚辞"], convert_t2s=False,
            base_boost=30.0, rhythmic=r.get("section", ""),
        )

    # 3. 曹操诗集
    for r in json.loads((cp_dir / "曹操诗集/caocao.json").read_text(encoding="utf-8")):
        add_poem(
            r.get("title", ""), "曹操", r.get("paragraphs", []),
            "汉魏", "曹操诗集", None, convert_t2s=False, base_boost=28.0,
        )

    # 4. 全唐诗 (poet.tang.*.json + 唐诗补录.json)
    tang_files = sorted((cp_dir / "全唐诗").glob("poet.tang.*.json"))
    bulu = cp_dir / "全唐诗/唐诗补录.json"
    if bulu.exists():
        tang_files.append(bulu)
    for fp in tang_files:
        for r in json.loads(fp.read_text(encoding="utf-8")):
            add_poem(
                str(r.get("title", "")), str(r.get("author", "")),
                r.get("paragraphs", []),
                "唐", "全唐诗", None, convert_t2s=True, base_boost=10.0,
            )

    # 5. 五代诗词：花间集 & 南唐二主词
    for fp in sorted((cp_dir / "五代诗词/huajianji").glob("huajianji-*-juan.json")):
        for r in json.loads(fp.read_text(encoding="utf-8")):
            add_poem(
                str(r.get("title") or r.get("rhythmic") or ""),
                str(r.get("author", "")),
                r.get("paragraphs", []),
                "五代", "花间集", GENRE_TO_ID["词"], convert_t2s=False,
                base_boost=20.0, rhythmic=str(r.get("rhythmic", "")),
            )
    for r in json.loads((cp_dir / "五代诗词/nantang/poetrys.json").read_text(encoding="utf-8")):
        add_poem(
            str(r.get("title") or r.get("rhythmic") or ""),
            str(r.get("author", "李煜")),
            r.get("paragraphs", []),
            "五代", "南唐二主词", GENRE_TO_ID["词"], convert_t2s=False,
            base_boost=26.0, rhythmic=str(r.get("rhythmic", "")),
        )

    # 6. 全宋词
    for fp in sorted((cp_dir / "宋词").glob("ci.song.*.json")):
        for r in json.loads(fp.read_text(encoding="utf-8")):
            rhy = str(r.get("rhythmic", ""))
            add_poem(
                rhy, str(r.get("author", "")),
                r.get("paragraphs", []),
                "宋", "全宋词", GENRE_TO_ID["词"], convert_t2s=False,
                base_boost=12.0, rhythmic=rhy,
            )

    # 7. 全宋诗
    for fp in sorted((cp_dir / "全唐诗").glob("poet.song.*.json")):
        for r in json.loads(fp.read_text(encoding="utf-8")):
            add_poem(
                str(r.get("title", "")), str(r.get("author", "")),
                r.get("paragraphs", []),
                "宋", "全宋诗", None, convert_t2s=True, base_boost=0.0,
            )

    # 8. 元曲
    for r in json.loads((cp_dir / "元曲/yuanqu.json").read_text(encoding="utf-8")):
        add_poem(
            str(r.get("title", "")), str(r.get("author", "")),
            r.get("paragraphs", []),
            "元", "元曲", GENRE_TO_ID["曲"], convert_t2s=False, base_boost=6.0,
        )

    # 9. 纳兰性德词集
    for r in json.loads((cp_dir / "纳兰性德/纳兰性德诗集.json").read_text(encoding="utf-8")):
        add_poem(
            str(r.get("title", "")), str(r.get("author", "纳兰性德")),
            r.get("para", []),
            "清", "纳兰性德词集", GENRE_TO_ID["词"], convert_t2s=False, base_boost=22.0,
        )

    # 10. 明清诗词 (Werneror/Poetry: 明 / 元末明初 / 明末清初 / 清 / 清末民国初 / 清末近现代初)
    werneror_dir = raw_dir / "Werneror-Poetry"
    if werneror_dir.exists():
        cipai_set = load_cipai_set(werneror_dir, t2s)
        werneror_sources: list[tuple[str, str, str]] = [
            ("元末明初.csv", "明", "明诗词"),
            ("明_1.csv", "明", "明诗词"),
            ("明_2.csv", "明", "明诗词"),
            ("明_3.csv", "明", "明诗词"),
            ("明_4.csv", "明", "明诗词"),
            ("明末清初.csv", "清", "清诗词"),
            ("清_1.csv", "清", "清诗词"),
            ("清_2.csv", "清", "清诗词"),
            ("清末民国初.csv", "清", "清诗词"),
            ("清末近现代初.csv", "清", "清诗词"),
        ]
        for fname, dynasty, collection in werneror_sources:
            fp = werneror_dir / fname
            if not fp.exists():
                continue
            with fp.open(encoding="utf-8", errors="replace", newline="") as f:
                reader = csv.reader(f)
                next(reader, None)  # skip header: 题目,朝代,作者,内容
                for row in reader:
                    if len(row) < 4:
                        continue
                    raw_title = t2s.convert(row[0].strip())
                    raw_author = t2s.convert(row[2].strip())
                    # Werneror/Poetry encodes unrepresentable rare glyphs as ASCII '?'
                    raw_content = t2s.convert(row[3].replace("?", "□"))
                    paras = split_content_to_paragraphs(raw_content)
                    if not paras:
                        continue
                    is_ci, rhythmic = detect_werneror_ci(raw_title, paras, cipai_set)
                    genre_id = GENRE_TO_ID["词"] if is_ci else None
                    base_boost = 4.0 if is_ci else 1.0
                    add_poem(
                        raw_title,
                        raw_author,
                        paras,
                        dynasty,
                        collection,
                        genre_id,
                        convert_t2s=False,
                        base_boost=base_boost,
                        rhythmic=rhythmic,
                    )

    # Sort descending by classic/popularity score so poemId 0..N-1 naturally puts masterpieces first
    poems.sort(key=lambda x: (-x["score"], x["dynasty_id"], x["collection_id"]))
    return poems


# ---------------------------------------------------------------------------
# Binary Varint Encoder & Gzip Writer
# ---------------------------------------------------------------------------

def encode_varint(buf: bytearray, val: int) -> None:
    while val >= 0x80:
        buf.append((val & 0x7F) | 0x80)
        val >>= 7
    buf.append(val)


def write_inverted_index_bin_gz(path: Path, num_chars: int, postings: list[list[int]]) -> int:
    buf = bytearray()
    buf.extend(struct.pack("<I", num_chars))
    for cid in range(num_chars):
        ids = postings[cid]
        encode_varint(buf, len(ids))
        prev = 0
        for pid in ids:
            encode_varint(buf, pid - prev)
            prev = pid
    data = gzip.compress(bytes(buf), compresslevel=9)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


def write_json_gz(path: Path, obj: Any) -> int:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    data = gzip.compress(raw, compresslevel=9)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


# ---------------------------------------------------------------------------
# Main Build Pipeline
# ---------------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser(description="Build shici-yunwei offline sharded index")
    parser.add_argument("--raw-dir", type=Path, default=Path(".raw-data"))
    parser.add_argument("--out-dir", type=Path, default=Path("public/data"))
    parser.add_argument("--block-size", type=int, default=2500)
    args = parser.parse_args()

    t0 = time.time()
    print("[1/6] Loading OpenCC T2S & Pinyin dictionaries...")
    t2s = SimpleT2S(args.raw_dir / "OpenCC/data/dictionary")
    pinyin_table = load_pinyin_table(args.raw_dir, t2s)

    print("[2/6] Loading popularity rank scores & classic anthologies...")
    cp_dir = args.raw_dir / "chinese-poetry"
    rank_scores = load_rank_scores(cp_dir, t2s)
    classic_set = load_classic_boost_set(cp_dir, t2s)

    print("[3/6] Ingesting & normalizing all poetry collections...")
    poems = load_all_poems(args.raw_dir, t2s, rank_scores, classic_set)
    total_poems = len(poems)
    print(f"      Loaded {total_poems:,} deduplicated poems in {time.time() - t0:.1f}s")

    # Build Pingshui lookup map first so we can detect 首句入韵 in rhyme_index
    print("[4/6] Building 4 rhyme books (平水韵/词林正韵/广韵/中华新韵)...")
    guangyun_sys, guangyun_miuk_chars = build_guangyun(args.raw_dir, t2s)
    pingshui_sys = build_pingshui(args.raw_dir, t2s, guangyun_miuk_chars)
    cilin_sys = build_cilin(args.raw_dir, t2s)

    # Pre-build char -> pingshui group set for 首句入韵 detection
    ps_char_groups: dict[str, set[str]] = defaultdict(set)
    for g in pingshui_sys["groups"]:
        for ch in g["chars"]:
            ps_char_groups[ch].add(g["id"])

    # Extract endings & build inverted indices
    print("[5/6] Indexing endings (整首末字 / 句末韵脚 / 任一分句尾) & columnar metadata...")
    author_to_id: dict[str, int] = {}
    authors_list: list[str] = []
    char_to_id: dict[str, int] = {}
    chars_list: list[str] = []

    def get_author_id(name: str) -> int:
        aid = author_to_id.get(name)
        if aid is None:
            aid = len(authors_list)
            author_to_id[name] = aid
            authors_list.append(name)
        return aid

    def get_char_id(ch: str) -> int:
        cid = char_to_id.get(ch)
        if cid is None:
            cid = len(chars_list)
            char_to_id[ch] = cid
            chars_list.append(ch)
        return cid

    end_postings: dict[int, list[int]] = defaultdict(list)
    rhyme_postings: dict[int, list[int]] = defaultdict(list)
    clause_postings: dict[int, list[int]] = defaultdict(list)

    col_dynasty = bytearray(total_poems)
    col_collection = bytearray(total_poems)
    col_genre = bytearray(total_poems)
    col_author_lo = bytearray(total_poems)
    col_author_hi = bytearray(total_poems)
    col_endchar_lo = bytearray(total_poems)
    col_endchar_hi = bytearray(total_poems)

    dynasty_counts = [0] * len(DYNASTIES)
    collection_counts = [0] * len(COLLECTIONS)
    genre_counts = [0] * len(GENRES)

    for pid, poem in enumerate(poems):
        aid = get_author_id(poem["author"])
        end_ch = poem["end_char"]
        end_cid = get_char_id(end_ch)
        end_ps = ps_char_groups.get(end_ch, set())

        col_dynasty[pid] = poem["dynasty_id"]
        col_collection[pid] = poem["collection_id"]
        col_genre[pid] = poem["genre_id"]
        col_author_lo[pid] = aid & 0xFF
        col_author_hi[pid] = (aid >> 8) & 0xFF
        col_endchar_lo[pid] = end_cid & 0xFF
        col_endchar_hi[pid] = (end_cid >> 8) & 0xFF

        dynasty_counts[poem["dynasty_id"]] += 1
        collection_counts[poem["collection_id"]] += 1
        genre_counts[poem["genre_id"]] += 1

        # 1) 整首末字
        end_postings[end_cid].append(pid)

        # 2) 句末韵脚 (。！？； + paragraph end + 首句入韵 if shares Pingshui rhyme with end_char)
        # 3) 任一分句尾 (all ，。！？；： clause endings)
        rhyme_set: set[str] = {end_ch}
        clause_set: set[str] = {end_ch}
        first_clause_checked = False

        for para in poem["paragraphs"]:
            cleaned = clean_line_for_chars(para)
            if not cleaned:
                continue
            p_last = extract_last_cjk(cleaned)
            if p_last:
                rhyme_set.add(p_last)
                clause_set.add(p_last)
            for seg in SENTENCE_SPLIT_RE.split(cleaned):
                sc = extract_last_cjk(seg)
                if sc:
                    rhyme_set.add(sc)
            for seg in CLAUSE_SPLIT_RE.split(cleaned):
                cc = extract_last_cjk(seg)
                if cc:
                    clause_set.add(cc)
                    if not first_clause_checked:
                        first_clause_checked = True
                        if end_ps and (ps_char_groups.get(cc, set()) & end_ps):
                            rhyme_set.add(cc)

        for ch in rhyme_set:
            rhyme_postings[get_char_id(ch)].append(pid)
        for ch in clause_set:
            clause_postings[get_char_id(ch)].append(pid)

    # Now finalize 中华新韵 using full corpus ending character set
    corpus_char_set = set(chars_list)
    xinyun_sys = build_xinyun(args.raw_dir, t2s, pinyin_table, corpus_char_set)
    systems = [pingshui_sys, cilin_sys, guangyun_sys, xinyun_sys]

    # Collect compact pinyin & T2S map for all chars present in rhyme books or corpus
    all_relevant_chars = set(corpus_char_set)
    for sys_obj in systems:
        for g in sys_obj["groups"]:
            all_relevant_chars.update(g["chars"])

    compact_pinyin: dict[str, str] = {}
    for ch in sorted(all_relevant_chars):
        reads = pinyin_table.get(ch)
        if reads:
            compact_pinyin[ch] = ",".join(reads[:4])

    compact_t2s: dict[str, str] = {}
    for trad, simp in t2s.char_map.items():
        if simp in all_relevant_chars or trad in all_relevant_chars:
            compact_t2s[trad] = simp

    # Write outputs
    print("[6/6] Writing compressed shards to", args.out_dir, "...")
    out_dir: Path = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    poems_dir = out_dir / "poems"
    poems_dir.mkdir(parents=True, exist_ok=True)
    # Clean stale blocks if any
    for old in poems_dir.glob("b_*.json.gz"):
        old.unlink()

    num_chars = len(chars_list)
    if len(authors_list) > 0xFFFF:
        raise ValueError(f"authors_list exceeds uint16 limit: {len(authors_list)}")
    if num_chars > 0xFFFF:
        raise ValueError(f"chars_list exceeds uint16 limit: {num_chars}")
    end_list = [end_postings.get(i, []) for i in range(num_chars)]
    rhyme_list = [rhyme_postings.get(i, []) for i in range(num_chars)]
    clause_list = [clause_postings.get(i, []) for i in range(num_chars)]

    sz_rhymes = write_json_gz(out_dir / "rhymes.json.gz", {
        "systems": systems,
        "t2s": compact_t2s,
        "pinyin": compact_pinyin,
    })
    sz_authors = write_json_gz(out_dir / "authors.json.gz", authors_list)
    sz_chars = write_json_gz(out_dir / "chars.json.gz", chars_list)

    meta_raw = (
        struct.pack("<I", total_poems)
        + bytes(col_dynasty)
        + bytes(col_collection)
        + bytes(col_genre)
        + bytes(col_author_lo)
        + bytes(col_author_hi)
        + bytes(col_endchar_lo)
        + bytes(col_endchar_hi)
    )
    meta_gz = gzip.compress(meta_raw, compresslevel=9)
    (out_dir / "meta.bin.gz").write_bytes(meta_gz)
    sz_meta = len(meta_gz)

    sz_end = write_inverted_index_bin_gz(out_dir / "end_index.bin.gz", num_chars, end_list)
    sz_rhyme = write_inverted_index_bin_gz(out_dir / "rhyme_index.bin.gz", num_chars, rhyme_list)
    sz_clause = write_inverted_index_bin_gz(out_dir / "clause_index.bin.gz", num_chars, clause_list)

    block_size = args.block_size
    num_blocks = math.ceil(total_poems / block_size)
    sz_poems_total = 0
    for b in range(num_blocks):
        start = b * block_size
        end = min(total_poems, start + block_size)
        chunk = []
        for p in poems[start:end]:
            # Compact tuple: [title, paragraphs] or [title, paragraphs, rhythmic]
            if p["rhythmic"] and p["rhythmic"] != p["title"]:
                chunk.append([p["title"], p["paragraphs"], p["rhythmic"]])
            else:
                chunk.append([p["title"], p["paragraphs"]])
        sz_poems_total += write_json_gz(poems_dir / f"b_{b:03d}.json.gz", chunk)

    manifest = {
        "version": 2,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "totalPoems": total_poems,
        "totalAuthors": len(authors_list),
        "totalIndexedChars": num_chars,
        "blockSize": block_size,
        "numBlocks": num_blocks,
        "dynasties": [
            {"id": i, "name": name, "count": dynasty_counts[i]}
            for i, name in enumerate(DYNASTIES)
        ],
        "collections": [
            {"id": i, "name": name, "count": collection_counts[i]}
            for i, name in enumerate(COLLECTIONS)
        ],
        "genres": [
            {"id": i, "name": name, "count": genre_counts[i]}
            for i, name in enumerate(GENRES)
        ],
        "rhymeSystems": [
            {
                "id": s["id"],
                "name": s["name"],
                "shortName": s["shortName"],
                "groupCount": len(s["groups"]),
            }
            for s in systems
        ],
        "sizes": {
            "rhymes": sz_rhymes,
            "authors": sz_authors,
            "chars": sz_chars,
            "meta": sz_meta,
            "endIndex": sz_end,
            "rhymeIndex": sz_rhyme,
            "clauseIndex": sz_clause,
            "poemsTotal": sz_poems_total,
        },
    }
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    elapsed = time.time() - t0
    print("\n=== Build Complete ===")
    print(f"Total poems:       {total_poems:,}")
    print(f"Total authors:     {len(authors_list):,}")
    print(f"Indexed chars:     {num_chars:,}")
    print(f"Poem blocks:       {num_blocks} (block_size={block_size})")
    print(f"rhymes.json.gz:    {sz_rhymes / 1024:.1f} KB")
    print(f"authors.json.gz:   {sz_authors / 1024:.1f} KB")
    print(f"chars.json.gz:     {sz_chars / 1024:.1f} KB")
    print(f"meta.bin.gz:       {sz_meta / 1024:.1f} KB")
    print(f"end_index.bin.gz:  {sz_end / 1024:.1f} KB")
    print(f"rhyme_index.bin.gz:{sz_rhyme / 1024:.1f} KB")
    print(f"clause_index.bin.gz:{sz_clause / 1024:.1f} KB")
    print(f"poems/*.json.gz:   {sz_poems_total / (1024*1024):.2f} MB")
    total_mb = (sz_rhymes + sz_authors + sz_chars + sz_meta + sz_end + sz_rhyme + sz_clause + sz_poems_total) / (1024 * 1024)
    print(f"TOTAL DATA SIZE:   {total_mb:.2f} MB  (elapsed {elapsed:.1f}s)")


if __name__ == "__main__":
    main()
