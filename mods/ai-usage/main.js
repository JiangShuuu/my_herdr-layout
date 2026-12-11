// AI 工具用量：讀已安裝的 Agent Usage（usagebar）外掛的
// `usagebar collect --format v1 --all --quotas-only` 輸出（格式見外掛的 docs/collect-json-v1.md）
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, checking, window, props, setShared } from "herdr";

// Agent Usage（usagebar）外掛的位置：資料夾名稱帶雜湊，每台電腦、每次更新都可能不同，所以用找的。
// 找不到時再試 PATH 上的 usagebar。
async function findUsagebar() {
  const r = await exec("/bin/sh", ["-c", 'for f in "$HOME"/.config/herdr/plugins/*/usagebar-*/bin/usagebar; do [ -x "$f" ] && { echo "$f"; exit 0; }; done; command -v usagebar'], { timeout: 10000 });
  return r.code === 0 ? r.stdout.trim().split("\n")[0] || null : null;
}
const REFRESH_MS = 60000;

const TAG = { "5h": "5 小時", "24h": "24 小時", "7d": "7 天", "30d": "30 天" };
const STATUS = { stale: "資料過舊", "needs-login": "需要登入", "no-data": "還沒有資料", unavailable: "無法讀取" };

// "2h 5m" / "5d 13h" → "2 小時 5 分" / "5 天 13 小時"
function zhDuration(s) {
  if (!s) return "";
  return s.replace(/(\d+)d/g, "$1 天").replace(/(\d+)h/g, "$1 小時").replace(/(\d+)m/g, "$1 分");
}

function staleText(min) {
  if (min == null) return "";
  if (min < 60) return `${min} 分鐘前的資料`;
  if (min < 60 * 24) return `${Math.round(min / 60)} 小時前的資料`;
  return `${Math.round(min / 60 / 24)} 天前的資料`;
}

export default class AiUsage extends View {
  init(_props, cx) {
    this.data = null;
    this.error = null;
    this.loading = false;
    this.updatedAt = null;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (window()?.visible === false) return; // 視窗隱藏時不更新
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.usagebar ??= await findUsagebar();
        if (!this.usagebar) throw new Error("找不到 usagebar：請先在 Herdr 安裝 Agent Usage 外掛");
        const r = await exec(this.usagebar, ["collect", "--format", "v1", "--all", "--quotas-only"], { timeout: 60000 });
        if (r.code === 0) {
          this.data = JSON.parse(r.stdout);
          this.error = null;
          this.updatedAt = new Date();
          this.publish();
        } else {
          this.error = (r.stderr || r.stdout).trim() || `usagebar 結束碼 ${r.code}`;
        }
      } catch (e) {
        this.error = String(e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  // 給左側欄的迷你用量（ai-usage-mini）用：只放顯示需要的欄位，不放 email 或帳號
  publish() {
    const providers = (this.data?.providers ?? [])
      .filter((p) => p.inUse && !p.sameAccountAs)
      .map((p) => ({
        label: p.label,
        family: p.family,
        status: p.status,
        windows: p.windows.map((w) => ({ tag: w.tag, slot: w.slot, displayPercent: w.displayPercent, band: w.band })),
      }));
    setShared("ai-usage.summary", { updatedAtMs: Date.now(), providers });
  }

  bandColor(t, band) {
    return band === "high" ? (t.ansi2 ?? t.accent) : band === "mid" ? (t.ansi3 ?? t.accent) : (t.ansi1 ?? t.accent);
  }

  // Antigravity 有兩個 7 天額度：primary 是 Gemini 模型，secondary 是其他家的模型（Claude、GPT…）
  windowLabel(p, w) {
    const base = TAG[w.tag] ?? w.tag;
    if (p.family === "agy") return w.slot === "secondary" ? `${base}・其他家模型` : `${base}・Gemini`;
    return base;
  }

  windowRow(t, w, dim, label) {
    const pct = Math.max(0, Math.min(100, Math.round((w.barFill ?? 0) * 100)));
    const run = w.runOut?.text ? w.runOut.text.replace(/^empty in ~?/, "照目前速度約 ").replace(/$/, " 用完") : "";
    return v_flex().gap(3)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().flex_1().text_color(t.muted).child(label))
        .child(div().text_color(dim ? t.dim : t.foreground).font_semibold().child(`剩 ${w.displayPercent}%`)))
      .child(div().h(6).w_full().rounded(3).bg(t.raised)
        .child(div().h_full().w(`${pct}%`).rounded(3).bg(dim ? t.dim : this.bandColor(t, w.band))))
      .when(!!w.resetIn, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(`${zhDuration(w.resetIn)}後重置`)))
      .when(!!run, (el) => el.child(div().text_size(11).text_color(t.ansi3 ?? t.dim).child(zhDuration(run))));
  }

  providerCard(t, p) {
    const stale = p.status === "stale";
    const ok = p.status === "ok" || stale;
    // Antigravity 的用量來自 agy 的 statusLine，要在 agy 裡對話過才有，而且只保留 4 小時
    const sub = stale ? staleText(p.staleMinutes)
      : p.family === "agy" && p.status === "no-data" ? "還沒有資料：在 agy 裡對話一次就會出現（資料只保留 4 小時）"
      : !ok ? (STATUS[p.status] ?? p.status) + (p.action ? `：${p.action}` : "")
      : "";
    return v_flex().gap(8).px(10).py(8).rounded(6).bg(t.surface)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().truncate().font_semibold().text_color(t.foreground).child(p.label))
        .when(!!p.planType, (el) => el.child(div().px(6).rounded(4).text_size(11)
          .border_1().border_color(t.border).text_color(t.muted).child(p.planType))))
      .when(!!sub, (el) => el.child(div().text_size(11).text_color(t.dim).child(sub)))
      .children(p.windows.map((w) => this.windowRow(t, w, stale, this.windowLabel(p, w))));
  }

  render(cx) {
    const t = theme();
    // 只列這台電腦有在用的工具（inUse），同一帳號重複的只列第一筆
    const providers = (this.data?.providers ?? []).filter((p) => p.inUse && !p.sameAccountAs);
    const pad = (n) => String(n).padStart(2, "0");
    const time = this.updatedAt ? `${pad(this.updatedAt.getHours())}:${pad(this.updatedAt.getMinutes())}` : "";

    const tabbed = !!props()?.tabbed; // 在分頁裡：不顯示標題，只留更新按鈕
    const header = h_flex().h(tabbed ? 30 : 46).px(12).gap(6).items_center().text_size(11).text_color(t.dim)
      .child(div().flex_1().child(tabbed ? "" : "AI 用量"))
      .child(div().id("ai-usage-refresh").px(6).rounded(4).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.refresh(cx))
        .child(this.loading ? "更新中…" : time ? `${time} 更新 ↻` : "↻"));

    let body;
    if (this.error && !this.data) {
      body = div().px(12).text_size(12).text_color(t.ansi1 ?? t.foreground).child(`讀不到用量：${this.error}`);
    } else if (!this.data) {
      body = div().px(12).text_size(12).text_color(t.dim).child("讀取中…");
    } else if (providers.length === 0) {
      body = div().px(12).text_size(12).text_color(t.dim).child("還沒有任何 AI 工具的用量資料");
    } else {
      body = v_flex().gap(6).px(6).children(providers.map((p) => this.providerCard(t, p)));
    }

    return v_flex().size_full().bg(t.chrome).text_size(13)
      .child(header)
      .child(v_flex().flex_1().min_h(0).pb(8).overflow_y_scrollbar().child(body)
        .when(!!this.error && !!this.data, (el) => el.child(div().px(12).pt(6).text_size(11)
          .text_color(t.ansi1 ?? t.dim).child(`上次更新失敗：${this.error}`))));
  }
}
