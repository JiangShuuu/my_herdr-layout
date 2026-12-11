// 切換 git 分支的對話框。由 git-panel 點分支時開啟，props：{ name, path, machine, overlay }
// 列出本機分支（最近 commit 的在前）和只在遠端的分支；輸入文字可以篩選，也可以用輸入的名稱建立新分支。
// 切換用 git switch：有未提交的改動時，git 會帶著改動過去；會衝突時 git 會拒絕，這裡把訊息顯示出來，不強制切換。
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, props, closeOverlay, theme, notify, run, checking } from "herdr";

const FMT = "%(refname)%00%(committerdate:relative)%00%(subject)%00%(upstream:short)%00%(upstream:track,nobracket)";

// 本機分支和遠端的同步狀態，來自 %(upstream:track)：「ahead 1, behind 2」、「gone」或空字串
function syncOf(upstream, track) {
  if (!upstream) return { kind: "none" };
  if (track === "gone") return { kind: "gone", upstream };
  const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
  return { kind: ahead || behind ? "diverged" : "synced", upstream, ahead, behind };
}

export default class GitSwitch extends View {
  init(_props, cx) {
    this.filter = "";
    this.at = 0;
    this.current = null;
    this.local = [];   // [{ name, when, subject }]
    this.remote = [];  // [{ name: "origin/x", short: "x", when, subject }]
    this.loading = true;
    this.running = null;
    this.error = null;
    this.input = InputState.new({ placeholder: "篩選分支，或輸入新分支名稱…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value().trim(); this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => { this.pick(this.items()[this.at], cx); });
    this.input.focus();
    cx.timer.after(300, () => this.input.focus());
    this.handle = cx.focus_handle();
    if (checking()) { this.loading = false; return; }
    this.load(cx);
    this.fetch(cx);
  }

  // 打開時在背景 git fetch --prune，讓同步狀態是最新的。不會跳出帳密詢問（拿不到就算了，用現有的資訊）。
  fetch(cx) {
    this.fetching = true;
    cx.spawn(async (cx) => {
      const { path, machine } = props();
      try {
        const r = await exec("sh", ["-c", "GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes' git fetch --prune --quiet"],
          { cwd: path, on: machine, timeout: 20000 });
        this.fetchFailed = r.code !== 0;
      } catch { this.fetchFailed = true; }
      this.fetching = false;
      this.fetchedAt = Date.now();
      this.load(cx);
    });
  }

  git(args, timeout = 10000) {
    const { path, machine } = props();
    return exec("git", args, { cwd: path, on: machine, timeout });
  }

  load(cx) {
    cx.spawn(async (cx) => {
      try {
        const [head, refs] = await Promise.all([
          this.git(["symbolic-ref", "-q", "--short", "HEAD"]),
          this.git(["--no-optional-locks", "for-each-ref", "--sort=-committerdate", `--format=${FMT}`, "refs/heads", "refs/remotes"]),
        ]);
        if (refs.code !== 0) throw new Error((refs.stderr || refs.stdout).trim());
        this.current = head.code === 0 ? head.stdout.trim() : null;
        const local = [], remote = [];
        for (const line of refs.stdout.split("\n")) {
          if (!line) continue;
          const [ref, when, subject, upstream, track] = line.split("\0");
          if (ref.startsWith("refs/heads/")) local.push({ name: ref.slice(11), when, subject, sync: syncOf(upstream, track) });
          else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) {
            const name = ref.slice(13);
            remote.push({ name, short: name.slice(name.indexOf("/") + 1), when, subject });
          }
        }
        const have = new Set(local.map((b) => b.name));
        this.local = local;
        // 本機已經有同名分支的遠端分支就不列
        this.remote = remote.filter((b) => !have.has(b.short));
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  // 目前要顯示的項目（篩選後），最後可能多一個「建立新分支」
  items() {
    const f = this.filter.toLowerCase();
    const match = (n) => !f || n.toLowerCase().includes(f);
    const out = [
      ...this.local.filter((b) => match(b.name)).map((b) => ({ kind: "local", ...b })),
      ...this.remote.filter((b) => match(b.name)).map((b) => ({ kind: "remote", ...b })),
    ];
    const exists = this.local.some((b) => b.name === this.filter) || this.remote.some((b) => b.name === this.filter || b.short === this.filter);
    if (this.filter && !exists && !/\s/.test(this.filter)) out.push({ kind: "new", name: this.filter });
    return out;
  }

  close() {
    closeOverlay(props().overlay);
  }

  pick(item, cx) {
    if (!item || this.running) return;
    if (item.kind === "local" && item.name === this.current) return this.close();
    const args = item.kind === "local" ? ["switch", item.name]
      : item.kind === "remote" ? ["switch", "--track", item.name]
      : ["switch", "-c", item.name];
    const target = item.kind === "remote" ? item.short : item.name;
    this.running = target;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try { r = await this.git(args, 60000); } catch (e) { r = { code: -1, stdout: "", stderr: String(e) }; }
      this.running = null;
      if (r.code === 0) {
        notify({ title: `${props().name}：已切換到 ${target}`, level: "success" });
        run("git-panel.refresh");
        this.close();
      } else {
        // 例如：未提交的改動會被覆蓋，git 拒絕切換
        this.error = (r.stderr || r.stdout).trim() || `git 結束碼 ${r.code}`;
      }
      cx.notify();
    });
  }

  row(t, item, i) {
    const on = i === this.at;
    const isCurrent = item.kind === "local" && item.name === this.current;
    const title = item.kind === "new" ? `建立新分支「${item.name}」並切換` : item.name;
    const tag = item.kind === "remote" ? "遠端" : item.kind === "new" ? "新" : isCurrent ? "目前" : "";
    return h_flex().id(`gs-${item.kind}-${item.name}`).h(40).px(10).gap(10).rounded(7).items_center().flex_none()
      .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).cursor_pointer()
      .on_click((_e, cx) => { this.at = i; this.pick(item, cx); })
      .child(div().w(14).flex_none().text_color(item.kind === "new" ? t.accent : t.dim).child(item.kind === "new" ? "+" : "⎇"))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.8).text_color(isCurrent ? t.accent : t.foreground).when(isCurrent, (el) => el.font_semibold()).child(title))
        .when(item.kind !== "new", (el) => el.child(div().truncate().text_size(11).text_color(t.dim)
          .child(`${item.when ?? ""}${item.subject ? ` · ${item.subject}` : ""}`))))
      .when(item.kind === "local" && Boolean(item.sync), (el) => el.child(this.syncBadge(t, item.sync)))
      .when(Boolean(tag), (el) => el.child(div().flex_none().px(6).rounded(4).text_size(10.5)
        .border_1().border_color(t.border).text_color(t.muted).child(tag)));
  }

  syncBadge(t, sync) {
    const green = t.ansi2 ?? t.accent, yellow = t.ansi3 ?? t.muted, red = t.ansi1 ?? t.muted;
    let text, color, tip;
    if (sync.kind === "none") { text = "沒有遠端"; color = t.dim; tip = "這個分支沒有設定追蹤的遠端分支（還沒 push 過）"; }
    else if (sync.kind === "gone") { text = "遠端已刪除"; color = red; tip = `${sync.upstream} 已經不在遠端了`; }
    else if (sync.kind === "synced") { text = "已同步"; color = green; tip = `和 ${sync.upstream} 一樣`; }
    else {
      text = [sync.ahead ? `↑${sync.ahead}` : "", sync.behind ? `↓${sync.behind}` : ""].filter(Boolean).join(" ");
      color = sync.behind ? yellow : t.accent;
      tip = [sync.ahead ? `有 ${sync.ahead} 個 commit 還沒 push` : "", sync.behind ? `落後 ${sync.upstream} ${sync.behind} 個 commit` : ""].filter(Boolean).join("，");
    }
    return div().id(`gs-sync-${sync.upstream ?? "none"}-${text}`).flex_none().text_size(11).text_color(color).tooltip(tip).child(text);
  }

  render(cx) {
    const t = theme();
    const items = this.items();
    if (this.at >= items.length) this.at = Math.max(0, items.length - 1);
    const body = this.loading ? div().px(10).text_color(t.dim).child("讀取分支中…")
      : items.length === 0 ? div().px(10).text_color(t.dim).child("沒有符合的分支")
      : v_flex().gap(1).children(items.map((it, i) => this.row(t, it, i)));
    return v_flex().id("git-switch").track_focus(this.handle).size_full().min_h(0).p(16).gap(10).bg(t.popover).text_size(12.5)
      .on_key_down((e, cx) => {
        const n = this.items().length;
        if (e.key === "escape") return this.close();
        if (e.key === "down" && n) this.at = (this.at + 1) % n;
        else if (e.key === "up" && n) this.at = (this.at + n - 1) % n;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("切換分支"))
        .child(div().flex_1().truncate().text_color(t.dim).child(`${props()?.name ?? ""}${this.current ? ` · 目前在 ${this.current}` : ""}`))
        .child(div().flex_none().text_size(11).text_color(this.fetchFailed ? (t.ansi3 ?? t.dim) : t.dim)
          .child(this.fetching ? "同步遠端資訊中…" : this.fetchFailed ? "無法連到遠端（顯示上次的資訊）" : this.fetchedAt ? "遠端資訊已更新" : ""))
        .child(div().id("gs-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(Input.new(this.input).h(34).flex_none().px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_color(t.foreground))
      .when(Boolean(this.running), (el) => el.child(div().text_color(t.muted).child(`切換到 ${this.running} 中…`)))
      .when(Boolean(this.error), (el) => el.child(div().px(10).py(8).rounded(6).bg(t.surface).text_size(11.5)
        .text_color(t.ansi1 ?? t.foreground).child(`切換失敗：${this.error}`)))
      .child(v_flex().id("gs-list").flex_1().min_h(0).overflow_y_scrollbar().child(body))
      .child(div().text_size(11).text_color(t.dim).child("↑ 未 push · ↓ 落後遠端 · ↑↓ 選擇 · Enter 切換 · 未提交的改動會帶過去，衝突時 git 會拒絕"));
  }
}
