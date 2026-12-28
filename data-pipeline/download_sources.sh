#!/usr/bin/env bash
# Reproducible upstream data downloader for shici-yunwei
set -euo pipefail

RAW_DIR="${1:-.raw-data}"
mkdir -p "$RAW_DIR"

clone_or_pull() {
  local url="$1"
  local dest="$RAW_DIR/$2"
  if [ -d "$dest/.git" ]; then
    echo "[update] $dest"
    git -C "$dest" pull --ff-only || true
  else
    echo "[clone]  $url -> $dest"
    git clone --depth 1 "$url" "$dest"
  fi
}

clone_or_pull "https://github.com/chinese-poetry/chinese-poetry.git" "chinese-poetry"
clone_or_pull "https://github.com/Werneror/Poetry.git" "Werneror-Poetry"
clone_or_pull "https://github.com/BYVoid/ytenx.git" "ytenx"
clone_or_pull "https://github.com/charlesix59/chinese_word_rhyme.git" "chinese_word_rhyme"
clone_or_pull "https://github.com/sunerpy/yunjian.git" "yunjian"
clone_or_pull "https://github.com/BYVoid/OpenCC.git" "OpenCC"
clone_or_pull "https://github.com/mozillazg/pinyin-data.git" "pinyin-data"

echo "All upstream datasets ready in $RAW_DIR"
