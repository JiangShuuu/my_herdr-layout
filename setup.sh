#!/bin/sh
# 在新電腦上套用這個 repo 的 Herdr 版面。
# 用法：先裝好 Herdr 並至少開過一次，再執行
#   curl -fsSL https://raw.githubusercontent.com/JiangShuuu/my_herdr-layout/main/setup.sh | sh
# 或 clone 到別處後執行 sh setup.sh
set -e
REPO="https://github.com/JiangShuuu/my_herdr-layout.git"
HOME_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

[ -d "$HOME_DIR" ] || { echo "找不到 $HOME_DIR：請先開一次 Herdr"; exit 1; }
cd "$HOME_DIR"

if [ -d .git ]; then
  echo "已經是 git repo，改用 git pull 更新"
  git pull --ff-only
  exit 0
fi

# 會被 repo 版本覆蓋的檔案先備份
STAMP=$(date +%Y%m%d-%H%M%S)
for f in keys.json settings.json; do
  [ -f "$f" ] && cp "$f" "$f.before-sync-$STAMP"
done

git init -q -b main
git remote add origin "$REPO"
git fetch -q origin
git reset -q --hard origin/main   # 只覆蓋 repo 裡有的檔案，其他 Herdr 檔案不動
git branch -q --set-upstream-to=origin/main main

if command -v herdr-app >/dev/null 2>&1; then
  herdr-app do layout.switch '{"name":"my-main"}' >/dev/null 2>&1 || true
fi
echo "完成：已切換到 my-main 版面（keys.json / settings.json 的舊版備份在 *.before-sync-$STAMP）"
