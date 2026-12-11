// my-main 右欄的分頁列：切換 stack「right-tools-stack」顯示的區塊。
// 可以收合成右邊一條窄軌（像左側欄收成 rail）：收合時藏起 stack，這個區塊撐滿整欄，直向只顯示圖示。
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, layout, shared, nextCommand, checking } from "herdr";

const COLUMN = "right-tools";
const BAR = "right-tabs";
const STACK = "right-tools-stack";
const RAIL = 44;
const DEFAULT_WIDTH = 260;
const TABS = [
  { id: "git-branches", label: "Git 分支", icon: "mods/workspace-chrome/git-branch.svg" },
  { id: "git-scm", label: "變更", icon: "mods/workspace-chrome/git-compare.svg" },
  { id: "ai-usage", label: "AI 用量", icon: "mods/right-tabs/gauge.svg" },
];

function find(n, id) {
  if (!n || typeof n !== "object") return null;
  if (n.id === id) return n;
  for (const c of n.children ?? []) {
    const r = find(c, id);
    if (r) return r;
  }
  return null;
}

export default class RightTabs extends View {
  init(_props, cx) {
    this.active = find(layout(), STACK)?.active ?? TABS[0].id;
    if (checking()) return;
    // keys.json 的 "right-tabs.toggle"
    cx.spawn(async (cx) => {
      for (;;) {
        if (await nextCommand() === "toggle") this.toggle();
        cx.notify();
      }
    });
  }

  folded() {
    return Boolean(find(layout(), STACK)?.hidden);
  }

  fold() {
    const px = find(layout(), COLUMN)?.size?.px;
    if (px && px > RAIL) localStorage.setItem("width", String(px));
    run("layout.hide", { id: STACK });
    run("layout.resize", { id: BAR, weight: 1 });
    run("layout.resize", { id: COLUMN, px: RAIL });
  }

  unfold() {
    const px = Number(localStorage.getItem("width")) || DEFAULT_WIDTH;
    run("layout.resize", { id: BAR, px: 46 });
    run("layout.show", { id: STACK });
    run("layout.resize", { id: COLUMN, px: Math.max(180, px) });
  }

  toggle() {
    this.folded() ? this.unfold() : this.fold();
  }

  select(id, cx) {
    this.active = id;
    run("layout.select", { stack: STACK, child: id });
    if (this.folded()) this.unfold();
    cx.notify();
  }

  label(tab) {
    const n = tab.id === "git-scm" ? shared("git-scm.count") : null;
    return n ? `${tab.label} ${n}` : tab.label;
  }

  toggleButton(t, folded) {
    return h_flex().id("right-fold").size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip(folded ? "展開右側欄" : "收合右側欄")
      .on_click((_e, cx) => { this.toggle(); cx.notify(); })
      .child(svg("mods/workspace-chrome/panel-right.svg").size(15));
  }

  render(cx) {
    const t = theme();
    this.active = find(layout(), STACK)?.active ?? this.active; // 用別的方式切換時也跟著更新
    const folded = this.folded();
    if (folded) {
      // 窄軌：收合鈕在最上面，對齊左側欄的高度；下面是各分頁的圖示，點了就展開到那一頁。
      return v_flex().id("right-tabs").size_full().pt(10).gap(4).items_center().bg(t.chrome)
        .child(this.toggleButton(t, true))
        .child(div().h(6))
        .children(TABS.map((tab) => {
          const n = tab.id === "git-scm" ? shared("git-scm.count") : null;
          return h_flex().id(`rail-${tab.id}`).relative().size(30).flex_none().items_center().justify_center().rounded(7)
            .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
            .tooltip(this.label(tab))
            .on_click((_e, cx) => this.select(tab.id, cx))
            .child(svg(tab.icon).size(16))
            .when(Boolean(n), (el) => el.child(div().absolute().top(1).right(1).px(3).rounded(6)
              .bg(t.accent).text_color(t.accent_foreground).text_size(9).child(String(n))));
        }));
    }
    return h_flex().id("right-tabs").size_full().px(8).gap(4).items_center().bg(t.chrome).text_size(12)
      .children(TABS.map((tab) => {
        const on = tab.id === this.active;
        return div().id(`tab-${tab.id}`).px(10).py(4).rounded(6).cursor_pointer()
          .text_color(on ? t.foreground : t.muted)
          .when(on, (el) => el.bg(t.selected).font_semibold())
          .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => this.select(tab.id, cx))
          .child(this.label(tab));
      }))
      .child(div().flex_1())
      .child(this.toggleButton(t, false));
  }
}
