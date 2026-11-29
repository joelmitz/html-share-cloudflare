#!/bin/bash
# README の画像（docs/images/dashboard.png・page-pc.png・mobile-inbox.png）を今の画面で撮り直す。
# 一覧・ページ・インボックスの見た目を変えたら、同じコミットで流す。写るのは架空のデータだけ。
# 使い方: scripts/readme-image.sh   （Chrome が要る。場所が違えば CHROME_PATH で指定）
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "${PROJECT_DIR}"
npm run -s build
node scripts/readme-image.mjs
