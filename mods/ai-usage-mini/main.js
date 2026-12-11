// 左側欄底部的迷你 AI 用量。資料來自 ai-usage 面板寫入的 shared("ai-usage.summary")，
// 自己不跑 usagebar。點一下切到右欄的「AI 用量」分頁。
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, shared, run, settings, checking } from "herdr";

// 每個額度的短標籤
function shortLabel(p, w) {
  if (p.family === "agy") return w.slot === "secondary" ? "其他" : "Gem";
  return w.tag;
}

export default class AiUsageMini extends View {
  init() {
    this.width = 268;
    this.height = null;
  }

  // 區塊高度跟著內容：有幾個工具就幾行，不留白。量內容的高度（視窗 px，要除以 zoom），
  // 加上上下 padding 6+6 和上框線 1，再用 layout.resize 調整 ai-usage-mini 區塊。
  fit(size) {
    if (checking()) return;
    const px = Math.ceil(size.height / (settings().zoom || 1)) + 13;
    if (px === this.height) return;
    this.height = px;
    run("layout.resize", { id: "ai-usage-mini", px });
  }

  bandColor(t, band) {
    return band === "high" ? (t.ansi2 ?? t.accent) : band === "mid" ? (t.ansi3 ?? t.accent) : (t.ansi1 ?? t.accent);
  }

  render(cx) {
    const t = theme();
    const summary = shared("ai-usage.summary");
    const providers = (summary?.providers ?? []).filter((p) => p.windows.length > 0);
    const narrow = this.width < 150; // 側欄收成窄條時：只顯示每個工具最低的剩餘量

    const root = v_flex().id("ai-usage-mini").size_full().px(narrow ? 4 : 12).py(6).gap(3)
      .bg(t.chrome).border_t_1().border_color(t.border).text_size(11).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); })
      .on_click(() => run("layout.select", { stack: "right-tools-stack", child: "ai-usage" }));

    const body = v_flex().id("ai-usage-mini-body").flex_none().gap(3)
      .on_size_change((size) => this.fit(size));
    if (providers.length === 0) {
      return root.child(body.child(div().text_color(t.dim).child(summary ? "沒有用量資料" : "AI 用量讀取中…")));
    }

    return root.child(body.children(providers.map((p) => {
      const stale = p.status === "stale";
      if (narrow) {
        const low = p.windows.reduce((a, w) => (w.displayPercent < a.displayPercent ? w : a));
        return h_flex().gap(4).items_center().justify_center()
          .child(div().w(6).h(6).rounded(3).bg(stale ? t.dim : this.bandColor(t, low.band)))
          .child(div().text_color(stale ? t.dim : t.muted).child(`${low.displayPercent}`));
      }
      return h_flex().gap(6).items_center()
        .child(div().w(64).flex_shrink_0().truncate().text_color(stale ? t.dim : t.muted).child(p.label))
        .children(p.windows.map((w) => h_flex().flex_1().min_w(0).gap(4).items_center()
          .child(div().w(24).flex_shrink_0().whitespace_nowrap().text_color(t.dim).child(shortLabel(p, w)))
          .child(div().flex_1().min_w(12).h(4).rounded(2).bg(t.raised)
            .child(div().h_full().w(`${Math.max(0, Math.min(100, w.displayPercent))}%`).rounded(2)
              .bg(stale ? t.dim : this.bandColor(t, w.band))))
          .child(div().w(32).flex_shrink_0().whitespace_nowrap().text_color(stale ? t.dim : t.foreground).child(`${w.displayPercent}%`))));
    })));
  }
}
