# my_herdr-layout

我的 [Herdr](https://herdr.dev) 介面設定（`my-main` 版面），用 git 在多台電腦之間同步。

這個 repo 就是 `~/.config/herdr-app` 本身，但只收版面框架需要的檔案（見 `.gitignore` 白名單）；
Herdr 自己產生的檔案、內建的版面和 mod、每台電腦的狀態都不在裡面。

## 內容

| 路徑 | 說明 |
|---|---|
| `layouts/my-main.json` | 版面：左側欄、中間分頁與終端機、右側工具欄 |
| `mods/my-side/` | 左側欄（從內建 `sheet-side` 複製）：每個 space 底下列出 tab；關閉的 tab 只是「收起」，結束的 tab 留下記錄，按垃圾桶才真的移除；左下角有命令面板按鈕 |
| `mods/my-tabs/` | 上方分頁列（從內建 `sheet-tabs` 複製）：× 和 cmd-w 改成收起，不顯示收起的 tab |
| `mods/right-tabs/` | 右欄分頁列：Git／AI 用量，可收合成窄軌（cmd-alt-b） |
| `mods/git-panel/` | 右欄「Git」：各 space 的 repo 清單（分支、同步狀態、pull），點 repo 看改動、暫存、捨棄、commit、push |
| `mods/git-switch/` | 切換分支對話框（顯示每個分支和遠端的同步狀態，可建立新分支） |
| `mods/git-diff/` | 點檔案時開的 diff 窗格 |
| `mods/ai-usage/`、`mods/ai-usage-mini/` | AI 工具用量（右欄＋左下角） |
| `mods/agent-handoff/` | 命令面板「交接給其他 agent」 |
| `keys.json` | 快捷鍵（cmd-w 收起 tab、cmd-alt-b 收合右欄…） |
| `settings.json` | 縮放等個人設定 |

## 在新電腦上安裝

1. 安裝 Herdr，打開一次後關掉或保持開著都可以。
2. 執行：
   ```sh
   curl -fsSL https://raw.githubusercontent.com/JiangShuuu/my_herdr-layout/main/setup.sh | sh
   ```
   會把 `~/.config/herdr-app` 變成這個 repo 的 git 工作目錄，覆蓋 `keys.json`、`settings.json`（舊的會備份成 `*.before-sync-<時間>`），並切到 `my-main`。Herdr 會即時重新載入，不用重開。

## 日常同步

```sh
cd ~/.config/herdr-app
git pull            # 拿其他電腦的改動（Herdr 會即時套用）
git add -A && git commit -m "..." && git push
```

`setup.sh` 用 HTTPS 拉取（公開 repo 不用登入）。要從那台電腦推送，改用 SSH：
`git remote set-url origin git@github.com:JiangShuuu/my_herdr-layout.git`

## 每台電腦各自設定（不在 repo 裡）

- **AI 用量**：需要在 Herdr 安裝 Agent Usage（usagebar）外掛；`ai-usage` 會自動找 `~/.config/herdr/plugins/*/usagebar-*/bin/usagebar`。Claude 的 5 小時／7 天額度要把 `~/.claude/settings.json` 的 statusLine 設成 usagebar 的 `bin/run-statusline.sh`；Antigravity 要在 agy 裡用 `/statusline` 設成 `usagebar antigravity-statusline`，且在 agy 對話過（資料保留 4 小時）。
- **禁止 commit 的分支**：在 `~/.config/herdr-app/git-scm.local.json` 寫 `{ "blocked": ["分支名"] }`，沒有這個檔案就不擋。
- `AGENTS.local.md`：這台電腦的設定筆記，給 agent 看。
- `layouts/.state/`：寬度、收合等點擊狀態，由 Herdr 管理。
