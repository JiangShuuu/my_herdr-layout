// 逐一勾選要捨棄的檔案，右邊預覽選中檔案的改動。由 git-branches 以 dialog 開啟，props：
// { name, path, machine, files: [{ code, path, orig? }], overlay }
// 只還原勾選的檔案：git --literal-pathspecs restore --source=HEAD --staged --worktree -- <檔案>
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, props, closeOverlay, theme, notify, run, settings, checking } from "herdr";

const LABEL = { M: "修改", A: "新增", D: "刪除", R: "改名", C: "複製", T: "類型", U: "衝突" };
const MAX_LINES = 800; // 預覽最多顯示的行數

function describe(code) {
  if (code.includes("U") || code === "AA" || code === "DD") return "衝突";
  const c = code[0] !== " " && code[0] !== "." ? code[0] : code[1];
  return LABEL[c] ?? code.trim();
}

export default class GitDiscard extends View {
  init(_props, cx) {
    this.picked = new Set();
    this.running = false;
    this.error = null;
    this.current = 0;   // 右邊正在預覽的檔案
    this.diffs = {};    // index → { loading, lines, more, error }
    this.mtimes = null; // index → 最後存檔時間（ms），已刪除的檔案是 null
    if (checking()) return;
    if (this.files().length) this.loadDiff(0, cx);
    this.loadTimes(cx);
  }

  files() {
    return props()?.files ?? [];
  }

  toggle(i) {
    if (this.picked.has(i)) this.picked.delete(i);
    else this.picked.add(i);
  }

  close() {
    closeOverlay(props().overlay);
  }

  show(i, cx) {
    this.current = i;
    if (!this.diffs[i]) this.loadDiff(i, cx);
    cx.notify();
  }

  // 和 HEAD 比較（含已 add 與未 add 的改動），也就是捨棄後會被還原的內容
  loadDiff(i, cx) {
    const p = props();
    const f = p.files[i];
    this.diffs[i] = { loading: true };
    cx.spawn(async (cx) => {
      const paths = f.orig ? [f.orig, f.path] : [f.path];
      let d;
      try {
        const r = await exec("git", ["--no-optional-locks", "--literal-pathspecs", "diff", "HEAD", "--no-color", "--no-ext-diff", "-M", "--", ...paths], {
          cwd: p.path, on: p.machine, timeout: 10000,
        });
        if (r.code !== 0) {
          d = { error: (r.stderr || r.stdout).trim() || `git 結束碼 ${r.code}` };
        } else {
          let lines = r.stdout.replace(/\n$/, "").split("\n");
          const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
          if (firstHunk > 0) lines = lines.slice(firstHunk); // 去掉 diff --git / index / --- / +++ 標頭
          d = { lines: lines.slice(0, MAX_LINES), more: Math.max(0, lines.length - MAX_LINES) };
          if (!r.stdout.trim()) d = { lines: [], more: 0 };
        }
      } catch (e) {
        d = { error: String(e) };
      }
      this.diffs[i] = d;
      cx.notify();
    });
  }

  // git 不記錄未 commit 改動的時間，這裡用檔案系統的最後修改時間（mtime）。
  // 用 perl 讀，macOS 和 Linux（遠端機器）都能用；檔案不存在（已刪除）就輸出空行
  loadTimes(cx) {
    const p = props();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("perl", ["-e", 'for (@ARGV) { my @s = lstat $_; print @s ? $s[9] : "", "\n" }', "--", ...p.files.map((f) => f.path)], {
          cwd: p.path, on: p.machine, timeout: 10000,
        });
        if (r.code === 0) {
          const lines = r.stdout.split("\n");
          this.mtimes = p.files.map((_f, i) => (lines[i] ? Number(lines[i]) * 1000 : null));
          cx.notify();
        }
      } catch {}
    });
  }

  ago(ms) {
    if (ms == null) return "";
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return "剛剛";
    if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
    const d = new Date(ms);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }

  fullTime(ms) {
    if (ms == null) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  discard(cx) {
    const p = props();
    const chosen = [...this.picked].sort((a, b) => a - b).map((i) => p.files[i]);
    if (chosen.length === 0 || this.running) return;
    // 改名的檔案要把新舊兩個路徑一起還原
    const paths = [...new Set(chosen.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])))];
    this.running = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("git", ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths], {
          cwd: p.path, on: p.machine, timeout: 30000,
        });
      } catch (e) {
        r = { code: -1, stdout: "", stderr: String(e) };
      }
      this.running = false;
      run("git-branches.refresh");
      if (r.code === 0) {
        notify({ title: `${p.name}：已捨棄 ${chosen.length} 個檔案的改動`, level: "success" });
        this.close();
      } else {
        const raw = (r.stderr || r.stdout).trim();
        this.error = raw.includes("index.lock")
          ? "這個 repo 有一個 git 鎖檔（.git/index.lock），代表有其他 git 指令正在執行，或之前的 git 指令中斷後留下了鎖檔。確認沒有其他 git 指令在跑之後，刪掉這個鎖檔再試一次。檔案沒有被改動。"
          : raw || `git 結束碼 ${r.code}`;
        cx.notify();
      }
    });
  }

  renderDiff(t) {
    const d = this.diffs[this.current];
    const mono = settings().font_family;
    const body = v_flex().flex_1().min_h(0).min_w(0).p(8).rounded(6).bg(t.background)
      .border_1().border_color(t.border).text_size(12).overflow_scrollbar()
      .when(typeof mono === "string" && mono.length > 0, (el) => el.font_family(mono));
    if (!d || d.loading) return body.child(div().text_color(t.dim).child("讀取中…"));
    if (d.error) return body.child(div().text_color(t.ansi1 ?? t.foreground).child(`讀不到改動：${d.error}`));
    if (d.lines.length === 0) return body.child(div().text_color(t.dim).child("沒有內容上的差異（可能只改了權限或檔案類型）"));
    const color = (l) =>
      l.startsWith("@@") ? t.accent
        : l.startsWith("+") ? (t.ansi2 ?? t.foreground)
        : l.startsWith("-") ? (t.ansi1 ?? t.foreground)
        : l.startsWith("\\") || l.startsWith("Binary") ? t.dim
        : t.muted;
    return body
      .children(d.lines.map((l) => div().whitespace_nowrap().flex_shrink_0().text_color(color(l)).child(l || " ")))
      .when(d.more > 0, (el) => el.child(div().pt(6).text_color(t.dim).child(`…還有 ${d.more} 行沒有顯示`)));
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const files = this.files();
    const all = files.length > 0 && this.picked.size === files.length;
    const n = this.picked.size;

    const box = (id, on, onClick) => div().id(id).w(14).h(14).flex_shrink_0().rounded(3).border_1()
      .border_color(on ? t.accent : t.input).bg(on ? t.accent : t.popover)
      .text_color(t.accent_foreground).text_size(10).flex().items_center().justify_center()
      .cursor_pointer()
      .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); })
      .child(on ? "✓" : "");

    // 點勾選框：勾選／取消；點檔名：在右邊預覽改動
    const rows = files.map((f, i) => h_flex()
      .id(`f-${i}`).gap(8).px(8).py(4).rounded(6).items_center().cursor_pointer()
      .when(i === this.current, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.show(i, cx))
      .child(box(`cb-${i}`, this.picked.has(i), (_e, cx) => { this.toggle(i); cx.notify(); }))
      .child(div().w(30).flex_shrink_0().text_size(11).text_color(t.dim).child(describe(f.code)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground)
        .child(f.orig ? `${f.orig} → ${f.path}` : f.path))
      .when(!!this.mtimes, (el) => el.child(div().flex_shrink_0().whitespace_nowrap().text_size(11).text_color(t.dim)
        .child(this.mtimes[i] == null ? "已刪除" : this.ago(this.mtimes[i])))));

    const button = (id, label, primary, enabled, onClick) => h_flex()
      .id(id).h(32).px(14).items_center().rounded(8).border_1()
      .border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick))
      .child(label);

    const cur = files[this.current];

    return v_flex().id("git-discard").size_full().min_h(0).p(18).gap(10).rounded(8)
      .bg(t.popover).text_size(13)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground)
          .child(`捨棄 ${p.name ?? ""} 的改動`))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().text_size(12).text_color(t.muted)
        .child("點檔名看改動，點方框勾選。勾選的檔案會還原成最後一次 commit 的內容（已 git add 的新檔案會被刪掉），無法復原。"))
      .child(h_flex().flex_1().min_h(0).gap(12).items_start()
        // 左：檔案清單
        .child(v_flex().w(300).h_full().flex_shrink_0().min_h(0).gap(2)
          .child(h_flex().id("all").gap(8).px(8).py(4).rounded(6).items_center().cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              this.picked = all ? new Set() : new Set(files.map((_f, i) => i));
              cx.notify();
            })
            .child(box("cb-all", all, (_e, cx) => {
              this.picked = all ? new Set() : new Set(files.map((_f, i) => i));
              cx.notify();
            }))
            .child(div().text_color(t.muted).child(`全選（${files.length} 個檔案）`)))
          .child(v_flex().flex_1().min_h(0).gap(1).border_t_1().border_color(t.border).pt(4)
            .overflow_y_scrollbar().children(rows)))
        // 右：改動預覽
        .child(v_flex().flex_1().h_full().min_w(0).min_h(0).gap(6)
          .child(h_flex().gap(8).text_size(12).text_color(t.dim)
            .child(div().flex_1().min_w(0).truncate()
              .child(cur ? (cur.orig ? `${cur.orig} → ${cur.path}` : cur.path) : ""))
            .when(!!cur && !!this.mtimes && this.mtimes[this.current] != null, (el) => el.child(
              div().flex_shrink_0().whitespace_nowrap().child(`最後修改 ${this.fullTime(this.mtimes[this.current])}`))))
          .child(this.renderDiff(t))))
      .when(!!this.error, (el) => el.child(div().text_size(12).text_color(t.ansi1 ?? t.foreground)
        .child(`捨棄失敗：${this.error}`)))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(button("no", "取消", false, !this.running, () => this.close()))
        .child(button("yes",
          this.running ? "捨棄中…" : n ? `捨棄 ${n} 個檔案` : "請先勾選檔案",
          true, n > 0 && !this.running, (_e, cx) => this.discard(cx))));
  }
}
