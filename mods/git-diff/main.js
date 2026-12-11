// git-panel 點檔案時開的 diff 窗格。讀 shared("git-diff.target")：
// { repo, machine, name, path, orig, mode: "staged" | "unstaged" | "untracked", at }
// 同一個 tab 只有一個，換檔案時直接換內容。
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, shared, settings, checking, panes, run, nextCommand } from "herdr";

const MAX_LINES = 3000;
const MODE = { staged: "已暫存的改動（和 HEAD 比較）", unstaged: "未暫存的改動（和暫存區比較）", untracked: "未追蹤的新檔案" };

export default class GitDiff extends View {
  init(_props, cx) {
    this.key = null;
    this.diff = null;
    if (checking()) return;
    const target = shared("git-diff.target");
    if (target) this.load(target, cx);
    // 窗格已經開著時，git-panel 換檔案會送 git-diff.show
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "show") {
          const t = shared("git-diff.target");
          if (t) this.load(t, cx);
          cx.notify();
        }
      }
    });
  }

  load(target, cx) {
    this.key = `${target.at}:${target.path}:${target.mode}`;
    this.diff = { loading: true };
    const key = this.key;
    cx.spawn(async (cx) => {
      const paths = target.orig ? [target.orig, target.path] : [target.path];
      const args = target.mode === "staged"
        ? ["--no-optional-locks", "--literal-pathspecs", "diff", "--cached", "--no-color", "--no-ext-diff", "-M", "--", ...paths]
        : target.mode === "untracked"
          ? ["--no-optional-locks", "diff", "--no-index", "--no-color", "--no-ext-diff", "--", "/dev/null", target.path]
          : ["--no-optional-locks", "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--", ...paths];
      let d;
      try {
        const r = await exec("git", args, { cwd: target.repo, on: target.machine, timeout: 15000 });
        // --no-index 有差異時結束碼是 1
        if (r.code === 0 || (target.mode === "untracked" && r.code === 1)) {
          let lines = r.stdout.replace(/\n$/, "").split("\n");
          const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
          if (firstHunk > 0) lines = lines.slice(firstHunk);
          d = r.stdout.trim() ? { lines: lines.slice(0, MAX_LINES), more: Math.max(0, lines.length - MAX_LINES) } : { lines: [], more: 0 };
        } else {
          d = { error: (r.stderr || r.stdout).trim() || `git 結束碼 ${r.code}` };
        }
      } catch (e) {
        d = { error: String(e) };
      }
      if (key === this.key) { this.diff = d; cx.notify(); }
    });
  }

  render(cx) {
    const t = theme();
    const target = shared("git-diff.target");

    const mono = settings().font_family;
    const root = v_flex().size_full().bg(t.background).min_h(0).min_w(0);
    if (!target) return root.child(div().p(12).text_color(t.dim).text_size(12).child("在「變更」分頁點一個檔案來看改動"));

    const close = () => {
      const me = panes().find((p) => p.mod === "git-diff" && p.focused) ?? panes().find((p) => p.mod === "git-diff");
      if (me) run("pane.close", { pane: me.pane });
    };

    const header = h_flex().px(12).py(8).gap(8).items_center().border_b_1().border_color(t.border).bg(t.surface)
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground)
          .child(target.orig ? `${target.orig} → ${target.path}` : target.path))
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${target.name}・${MODE[target.mode] ?? target.mode}`)))
      .child(div().id("diff-close").px(6).py(2).rounded(4).text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => close()).child("關閉"));

    const d = this.diff;
    const body = v_flex().flex_1().min_h(0).min_w(0).p(10).text_size(12).overflow_scrollbar()
      .when(typeof mono === "string" && mono.length > 0, (el) => el.font_family(mono));
    let content;
    if (!d || d.loading) content = body.child(div().text_color(t.dim).child("讀取中…"));
    else if (d.error) content = body.child(div().text_color(t.ansi1 ?? t.foreground).child(`讀不到改動：${d.error}`));
    else if (d.lines.length === 0) content = body.child(div().text_color(t.dim).child("沒有內容上的差異（檔案可能已經 commit、還原，或只改了權限）"));
    else {
      const color = (l) => l.startsWith("@@") ? t.accent
        : l.startsWith("+") ? (t.ansi2 ?? t.foreground)
        : l.startsWith("-") ? (t.ansi1 ?? t.foreground)
        : l.startsWith("\\") || l.startsWith("Binary") ? t.dim : t.muted;
      content = body
        .children(d.lines.map((l) => div().whitespace_nowrap().flex_shrink_0().text_color(color(l)).child(l || " ")))
        .when(d.more > 0, (el) => el.child(div().pt(6).text_color(t.dim).child(`…還有 ${d.more} 行沒有顯示`)));
    }
    return root.child(header).child(content);
  }
}
