// 右欄「Git」分頁：上面是各 space 的 repo 清單（分支、同步狀態），點一個 repo 就在下面看它的改動、
// commit、push、pull。樣式比照左側欄（my-side）：圓角列、hover 才出現的圖示按鈕、淡色的次要資訊。
// 防護：git-scm.local.json 列出的分支不能 commit／push；main／master 先確認；敏感檔案（.env、*.pem…）不能暫存或 commit；
// 不提供 --no-verify 和 force push；push 前列出要推送的 commit。
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import {
  theme, run, checking, window, shared, setShared, panes, spaces, notify, settings, nextCommand,
  readTextFile, appHome, openOverlay, watchFolder,
} from "herdr";
import { git, findRepos, loadStatus, quickStatus, isSensitive, CODE, ago, mtimes } from "./git.js";

const PROTECTED = ["main", "master"];
// 禁止 commit/push 的分支：每台電腦自己設定，放在 ~/.config/herdr-app/git-scm.local.json
// （不進 git repo），例如 { "blocked": ["release"] }。沒有這個檔案就不擋任何分支。
let BLOCKED = [];
const ARM_MS = 4000;          // 捨棄要在幾毫秒內按第二次
const LIST_POLL = 20000;      // repo 清單的輪詢（本機 repo 另外靠 watchFolder 即時更新）
const DETAIL_POLL = 6000;     // 選中 repo 的輪詢
const ICON = (name) => `mods/git-panel/icons/${name}.svg`;
const CHROME = (name) => `mods/workspace-chrome/${name}.svg`;

const keyOf = (r) => (r ? `${r.machine ?? ""}:${r.path}` : "");

export default class GitPanel extends View {
  init(_props, cx) {
    this.repos = [];           // findRepos()
    this.quick = {};           // key → quickStatus
    this.selected = localStorage.getItem("selected");
    this.st = null;            // 選中 repo 的完整狀態（loadStatus）
    this.times = {};
    this.hover = null;         // 游標所在的列（只有它顯示圖示按鈕）
    this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
    this.running = {};         // key → "pull"，清單上的動作
    this.busy = null;          // "commit" | "push" | "pull"，選中 repo 的長動作
    this.error = null;         // { title, text }
    this.confirm = null;       // { title, body, lines, yes, run }
    this.armed = null;         // { key, at }：捨棄第一次按下
    this.watches = new Map();  // key → 進行中的 watchFolder
    this.height = 600;
    this.lastSpace = null;
    this.msg = TextareaState.new({ placeholder: "commit 訊息", rows: 2 });
    this.msg.set_auto_grow(2, 8);
    this.msg.on("change", (_e, cx) => cx.notify());
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const local = JSON.parse(await readTextFile(`${appHome()}/git-scm.local.json`));
        if (Array.isArray(local?.blocked)) BLOCKED = local.blocked.filter((b) => typeof b === "string");
      } catch {}
      cx.notify();
    });
    // git-switch 切換分支後會送 git-panel.refresh
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "refresh") { this.refreshAll(cx); this.refreshDetail(cx); }
      }
    });
    // 先用上次的 repo 清單畫出來、讀選中 repo 的狀態，同時在背景重新找 repo
    try {
      const cached = JSON.parse(localStorage.getItem("repos") ?? "[]");
      if (Array.isArray(cached)) this.repos = cached;
    } catch {}
    if (this.repo()) this.refreshDetail(cx);
    this.reloadRepos(cx);
    cx.timer.every(LIST_POLL, (cx) => { if (window()?.visible !== false) this.reloadRepos(cx); });
    cx.timer.every(DETAIL_POLL, (cx) => { if (window()?.visible !== false) this.refreshDetail(cx); });
    // 換 space 時跟著換 repo。不能在 render 裡做：render 的 cx 不能拿來跑背景工作
    cx.timer.every(400, (cx) => this.followSpace(cx));
  }

  // ---------- 資料 ----------
  repo() {
    return this.repos.find((r) => keyOf(r) === this.selected) ?? null;
  }

  select(r, cx) {
    if (keyOf(r) === this.selected) return;
    this.selected = keyOf(r);
    localStorage.setItem("selected", this.selected);
    this.st = null;
    this.times = {};
    this.confirm = null;
    this.error = null;
    this.refreshDetail(cx);
  }

  // 目前的 space 換了，而選中的 repo 不在裡面：改選這個 space 的第一個 repo
  followSpace(cx) {
    const active = spaces().find((s) => s.active)?.id ?? null;
    if (active === this.lastSpace) return;
    this.lastSpace = active;
    const cur = this.repo();
    if (cur && cur.spaceId === active) return;
    const first = this.repos.find((r) => r.spaceId === active);
    if (first) this.select(first, cx);
  }

  reloadRepos(cx) {
    if (this.reloading) return;
    this.reloading = true;
    cx.spawn(async (cx) => {
      try {
        this.repos = await findRepos();
        localStorage.setItem("repos", JSON.stringify(this.repos));
        if (!this.repo() && this.repos.length) {
          this.select(this.repos.find((r) => r.active) ?? this.repos[0], cx);
        }
        this.lastSpace = null;
        this.followSpace(cx);
        this.watchRepos(cx);
        await this.refreshAll(cx);
      } finally {
        this.reloading = false;
        cx.notify();
      }
    });
  }

  async refreshAll(cx) {
    const results = await Promise.all(this.repos.map((r) => quickStatus(r)));
    this.repos.forEach((r, i) => { this.quick[keyOf(r)] = results[i]; });
    cx.notify();
  }

  async refreshOne(r, cx) {
    this.quick[keyOf(r)] = await quickStatus(r);
    if (keyOf(r) === this.selected) this.refreshDetail(cx);
    cx.notify();
  }

  refreshDetail(cx) {
    const repo = this.repo();
    if (!repo) return;
    if (this.loadingDetail && Date.now() - this.loadingDetail < 30000) { this.detailAgain = true; return; }
    const token = this.loadingDetail = Date.now();
    cx.spawn(async (cx) => {
      try {
        const st = await loadStatus(repo);
        if (keyOf(repo) !== this.selected) return;
        this.st = st;
        if (!st.error) {
          const paths = [...new Set([...st.staged, ...st.unstaged, ...st.untracked, ...st.conflicts].map((f) => f.path))];
          const ts = await mtimes(repo, paths);
          this.times = Object.fromEntries(paths.map((p, i) => [p, ts[i]]));
          setShared("git.count", st.staged.length + new Set([...st.unstaged, ...st.untracked, ...st.conflicts].map((f) => f.path)).size);
        }
      } catch (e) {
        if (keyOf(repo) === this.selected) this.st = { error: String(e?.message ?? e) };
      } finally {
        if (this.loadingDetail === token) { this.loadingDetail = 0; this.manual = false; }
        cx.notify();
        if (this.detailAgain && !this.loadingDetail) { this.detailAgain = false; this.refreshDetail(cx); }
      }
    });
  }

  // 本機 repo：檔案一有變動就更新那個 repo（連續的變動合併成一次，最多每 0.4 秒一次）
  watchRepos(cx) {
    const want = new Set(this.repos.filter((r) => !r.machine).map(keyOf));
    for (const [k, w] of this.watches) if (!want.has(k)) { w.cancel(); this.watches.delete(k); }
    for (const r of this.repos) {
      const k = keyOf(r);
      if (r.machine || this.watches.has(k)) continue;
      cx.spawn(async (cx) => {
        try {
          for (;;) {
            const w = watchFolder(r.path);
            this.watches.set(k, w);
            const changed = await w;
            if (this.watches.get(k) !== w) return;
            if (!changed.length) continue;
            await cx.sleep(400);
            if (this.watches.get(k) !== w) return;
            await this.refreshOne(r, cx);
          }
        } catch {
          this.watches.delete(k);
        }
      });
    }
  }

  // ---------- 動作（選中的 repo）----------
  fail(title, r) {
    const text = (r.err || r.out || "").trim() || `git 結束碼 ${r.code}`;
    this.error = { title, text: text.split("\n").slice(-40).join("\n") };
  }

  // 跑完重新整理清單和詳細狀態
  after(cx, repo) {
    this.refreshOne(repo, cx);
    this.refreshDetail(cx);
  }

  // 先改畫面再跑 git：暫存
  stage(cx, files) {
    const repo = this.repo(), st = this.st;
    const ok = files.filter((f) => !isSensitive(f.path));
    if (!repo || !st || ok.length === 0) return;
    const paths = new Set(ok.map((f) => f.path));
    const moved = ok.map((f) => ({ ...f, code: f.code === "?" ? "A" : f.code }));
    st.unstaged = st.unstaged.filter((f) => !paths.has(f.path));
    st.untracked = st.untracked.filter((f) => !paths.has(f.path));
    st.staged = [...st.staged.filter((f) => !paths.has(f.path)), ...moved];
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await git(repo, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
      if (!r.ok) this.fail("暫存失敗", r);
      this.after(cx, repo);
    });
  }

  unstage(cx, files) {
    const repo = this.repo(), st = this.st;
    if (!repo || !st || files.length === 0) return;
    const paths = [...new Set(files.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])))];
    const set = new Set(files.map((f) => f.path));
    st.staged = st.staged.filter((f) => !set.has(f.path));
    for (const f of files) {
      if (f.code === "A") st.untracked.push({ path: f.path, code: "?" });
      else if (!st.unstaged.some((u) => u.path === f.path)) st.unstaged.push({ path: f.path, code: f.code });
    }
    cx.notify();
    cx.spawn(async (cx) => {
      const args = st.hasHead
        ? ["--literal-pathspecs", "restore", "--staged", "--", ...paths]
        : ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--", ...paths]; // 還沒有任何 commit
      const r = await git(repo, args);
      if (!r.ok) this.fail("取消暫存失敗", r);
      this.after(cx, repo);
    });
  }

  // 捨棄：改過的檔案還原工作區（已暫存的部分保留），未追蹤的檔案刪除。要按兩次
  discard(cx, key, files, untracked) {
    const repo = this.repo(), st = this.st;
    if (!repo || !st) return;
    if (!this.armed || this.armed.key !== key || Date.now() - this.armed.at > ARM_MS) {
      this.armed = { key, at: Date.now() };
      cx.notify();
      return;
    }
    this.armed = null;
    const paths = files.map((f) => f.path);
    const set = new Set(paths);
    if (untracked) st.untracked = st.untracked.filter((f) => !set.has(f.path));
    else st.unstaged = st.unstaged.filter((f) => !set.has(f.path));
    cx.notify();
    cx.spawn(async (cx) => {
      const r = untracked
        ? await git(repo, ["--literal-pathspecs", "clean", "-f", "-q", "--", ...paths])
        : await git(repo, ["--literal-pathspecs", "restore", "--worktree", "--", ...paths]);
      if (!r.ok) this.fail("捨棄失敗", r);
      this.after(cx, repo);
    });
  }

  // 長動作：commit／push／pull，同一時間只跑一個
  long(cx, kind, fn) {
    if (this.busy) return;
    const repo = this.repo();
    this.busy = kind;
    this.confirm = null;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await fn(repo); } finally {
        this.busy = null;
        this.after(cx, repo);
        cx.notify();
      }
    });
  }

  branchGuard(action) {
    const b = this.st?.branch;
    if (b && BLOCKED.includes(b)) {
      this.error = { title: `不能在 ${b} 上${action}`, text: `這台電腦的設定（git-scm.local.json）禁止在 ${b} 上 commit 或 push。請切到其他分支。` };
      return false;
    }
    return true;
  }

  // 依序顯示確認框，全部按確定才執行 done
  runSteps(cx, steps, done) {
    if (steps.length === 0) return done();
    const [step, ...rest] = steps;
    this.confirm = { ...step, run: (cx) => { this.confirm = null; this.runSteps(cx, rest, done); cx.notify(); } };
    cx.notify();
  }

  startCommit(cx) {
    const st = this.st;
    const message = this.msg.value().trim();
    if (!st || st.error || !message || this.busy) return;
    this.error = null;
    if (!this.branchGuard("commit")) return cx.notify();
    if (st.operation) {
      this.error = { title: `正在${st.operation}中`, text: `先在終端機完成或中止${st.operation}，再回來 commit。` };
      return cx.notify();
    }
    if (st.conflicts.length) {
      this.error = { title: "還有衝突沒解決", text: st.conflicts.map((f) => f.path).join("\n") };
      return cx.notify();
    }
    const badStaged = st.staged.filter((f) => isSensitive(f.path));
    if (badStaged.length) {
      this.error = { title: "已暫存的檔案裡有敏感檔案", text: `不能 commit 這些檔案，請先取消暫存：\n${badStaged.map((f) => f.path).join("\n")}` };
      return cx.notify();
    }
    // 沒有暫存任何檔案：按鈕寫的是「暫存全部並 Commit」，直接全部暫存（不含敏感檔案）
    const stageFirst = st.staged.length === 0 ? [...st.unstaged, ...st.untracked].filter((f) => !isSensitive(f.path)) : null;
    if (stageFirst && stageFirst.length === 0) return;
    const steps = [];
    if (st.branch && PROTECTED.includes(st.branch)) {
      steps.push({
        title: `你在 ${st.branch} 上 commit`,
        body: `一般流程是從 ${st.branch} 開分支再開 PR。確定要直接 commit 到 ${st.branch} 嗎？`,
        yes: `commit 到 ${st.branch}`,
      });
    }
    this.runSteps(cx, steps, () => this.long(cx, "commit", async (repo) => {
      if (stageFirst) {
        const a = await git(repo, ["--literal-pathspecs", "add", "-A", "--", ...new Set(stageFirst.map((f) => f.path))]);
        if (!a.ok) return this.fail("暫存失敗", a);
      }
      // commit 前檢查（例如 husky 跑測試）可能跑很久：給 10 分鐘
      const r = await git(repo, ["commit", "-m", message], 600000);
      if (r.ok) {
        this.msg.set_value("");
        notify({ title: `${repo.name}：commit 完成`, body: r.out.trim().split("\n")[0], level: "success" });
      } else this.fail("commit 失敗（訊息已保留）", r);
    }));
  }

  startPush(cx) {
    const st = this.st, repo = this.repo();
    if (!st || st.error || this.busy) return;
    this.error = null;
    if (!this.branchGuard("push")) return cx.notify();
    if (!st.branch) {
      this.error = { title: "目前不在任何分支上（detached HEAD）", text: "先切到一個分支再 push。" };
      return cx.notify();
    }
    if (st.upstream && st.ahead === 0) {
      notify({ title: `${repo.name}：沒有要推送的 commit`, level: "info" });
      return;
    }
    cx.spawn(async (cx) => {
      const range = st.upstream ? "@{u}..HEAD" : "HEAD";
      const log = await git(repo, ["log", "--oneline", "--no-decorate", "-n", "30", range]);
      const lines = log.ok ? log.out.trim().split("\n").filter(Boolean) : [];
      let remote = "origin";
      if (!st.upstream) {
        const rem = await git(repo, ["remote"]);
        const names = rem.ok ? rem.out.trim().split("\n").filter(Boolean) : [];
        if (names.length === 0) {
          this.error = { title: "這個 repo 沒有設定遠端", text: "" };
          return cx.notify();
        }
        remote = names.includes("origin") ? "origin" : names[0];
      }
      const steps = [];
      if (PROTECTED.includes(st.branch)) {
        steps.push({
          title: `你要直接 push 到 ${st.branch}`,
          body: `一般流程是從 ${st.branch} 開分支再開 PR。確定要直接 push 到 ${st.branch} 嗎？`,
          yes: `push 到 ${st.branch}`,
        });
      }
      steps.push({
        title: st.upstream ? `推送到 ${st.upstream}` : `發布到 ${remote}/${st.branch}`,
        body: st.upstream ? `會推送這 ${st.ahead} 個 commit：` : "這個分支還沒在遠端，會推送目前所有的 commit 並設定追蹤（最多列 30 個）：",
        lines,
        yes: st.upstream ? "推送" : "發布",
      });
      this.runSteps(cx, steps, () => this.long(cx, "push", async (repo) => {
        const r = await git(repo, st.upstream ? ["push"] : ["push", "-u", remote, "HEAD"], 180000);
        if (r.ok) notify({ title: `${repo.name}：push 完成`, level: "success" });
        else {
          const t = r.err || r.out;
          this.fail(/rejected|non-fast-forward|fetch first/.test(t) ? "push 被拒絕：遠端有你沒有的 commit，先 pull 再 push" : "push 失敗", r);
        }
      }));
    });
  }

  // pull --ff-only：只在能快轉時更新。清單上的 pull 用 running 標記，不擋其他操作
  pull(cx, repo) {
    const k = keyOf(repo);
    if (this.running[k]) return;
    this.running[k] = "pull";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await git(repo, ["pull", "--ff-only"], 180000);
      delete this.running[k];
      if (r.ok) notify({ title: `${repo.name}：pull 完成`, body: r.out.trim().split("\n").pop() ?? "", level: "success" });
      else notify({ title: `${repo.name}：pull 失敗（只接受快轉）`, body: (r.err || r.out).trim().split("\n").slice(-3).join("\n"), level: "error", timeout: 10000 });
      this.after(cx, repo);
    });
  }

  openSwitch(repo) {
    openOverlay({ mod: "git-switch", kind: "dialog", width: 520, height: 520,
      props: { name: repo.name, path: repo.path, machine: repo.machine } });
  }

  openDiff(f, mode) {
    const repo = this.repo();
    setShared("git-diff.target", {
      repo: repo.path, machine: repo.machine, name: repo.name,
      path: f.path, orig: f.orig ?? null, mode, at: Date.now(),
    });
    // 目前 tab 已經有 diff 窗格就換內容，沒有才開新的
    const tab = spaces().find((s) => s.active)?.tabs.find((t) => t.active);
    if (panes().some((p) => p.mod === "git-diff" && p.tab === tab?.id)) run("git-diff.show");
    else run("pane.split", { direction: "right", mod: "git-diff" });
  }

  // ---------- 畫面元件 ----------
  hoverable(el, key) {
    return el.on_hover((h, cx) => {
      const next = h ? key : this.hover === key ? null : this.hover;
      if (next !== this.hover) { this.hover = next; cx.notify(); }
    });
  }

  // 20×20 的圖示按鈕，和左側欄一樣
  iconButton(t, id, icon, tip, onClick, opts = {}) {
    const color = opts.danger ? (t.ansi1 ?? t.foreground) : t.dim;
    return h_flex().id(id).h(20).min_w(20).px(opts.label ? 5 : 0).gap(3).flex_none().items_center().justify_center().rounded(5)
      .text_color(color).when(!!opts.armed, (el) => el.bg(t.ansi1 ?? t.accent).text_color(t.solid_foreground))
      .when(!opts.armed && !opts.disabled, (el) => el.hover((s) => s.bg(t.hover).text_color(opts.danger ? color : t.foreground)))
      .when(!!opts.disabled, (el) => el.opacity(0.4))
      .cursor_pointer().tooltip(opts.armed ? "再按一次確定" : tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!opts.disabled) onClick(cx); })
      .child(opts.spin ? svg(CHROME("spinner")).size(12).spin(900) : svg(opts.armed ? CHROME("check") : icon).size(12))
      .when(!!opts.label, (el) => el.child(div().text_size(11).child(opts.label)));
  }

  syncBadges(t, q) {
    if (!q) return [];
    const out = [];
    if (q.ahead) out.push(div().text_color(t.accent).child(`↑${q.ahead}`));
    if (q.behind) out.push(div().text_color(t.ansi3 ?? t.muted).child(`↓${q.behind}`));
    if (q.dirty) out.push(div().text_color(t.ansi3 ?? t.muted).child(`●${q.dirty}`));
    if (!out.length && q.upstream) out.push(svg(CHROME("check")).size(11).text_color(t.dim));
    return out;
  }

  // ---------- repo 清單 ----------
  repoList(t) {
    const groups = [];
    // 依左側欄的 space 順序分組，組內依路徑排序
    const order = spaces().map((s) => s.id);
    for (const r of this.repos) {
      let g = groups.find((x) => x.id === r.spaceId);
      if (!g) groups.push(g = { id: r.spaceId, name: r.spaceName, active: r.active, repos: [] });
      g.repos.push(r);
    }
    groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const g of groups) g.repos.sort((a, b) => a.path.localeCompare(b.path));
    if (!groups.length) {
      return [div().px(10).py(6).text_size(12).text_color(t.dim).child(this.reloading ? "尋找 repo 中…" : "目前的 space 都沒有 git repo")];
    }
    return groups.flatMap((g) => {
      const folded = this.folded.has(g.id);
      const head = h_flex().id(`gp-space-${g.id}`).h(24).px(6).gap(5).flex_none().items_center().rounded(6)
        .text_size(11.5).text_color(g.active ? t.muted : t.dim).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(g.id) : this.folded.add(g.id);
          localStorage.setItem("folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(svg(CHROME(folded ? "chevron-right" : "chevron-down")).size(11).flex_none())
        .child(div().flex_1().min_w(0).truncate().font_medium().child(g.name))
        .when(folded, (el) => el.child(div().text_size(11).child(String(g.repos.length))));
      return [head, ...(folded ? [] : g.repos.map((r) => this.repoRow(t, r)))];
    });
  }

  repoRow(t, r) {
    const k = keyOf(r);
    const on = k === this.selected;
    const q = this.quick[k];
    const hovered = this.hover === `repo:${k}`;
    const branch = q ? (q.detached ? "detached" : q.branch) : "…";
    const row = h_flex().id(`gp-repo-${k}`).h(28).pl(22).pr(6).gap(8).flex_none().items_center().rounded(7).text_size(12.5)
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.select(r, cx);
        run("space.select", { id: r.spaceId });
        cx.notify();
      })
      .child(div().flex_initial().min_w(40).truncate().text_color(on ? t.foreground : t.muted).child(r.name))
      .child(h_flex().flex_1().min_w(0).gap(3).items_center().text_size(11.5).text_color(t.dim)
        .child(svg(CHROME("git-branch")).size(11).flex_none())
        .child(div().min_w(0).truncate().child(branch ?? "")));
    if (hovered || this.running[k]) {
      return this.hoverable(row, `repo:${k}`)
        .child(this.iconButton(t, `gp-switch-${k}`, CHROME("git-branch"), "切換分支", () => this.openSwitch(r)))
        .child(this.iconButton(t, `gp-pull-${k}`, ICON("arrow-down"), q?.behind ? `pull（落後 ${q.behind}）` : "pull", (cx) => this.pull(cx, r),
          { spin: !!this.running[k] }));
    }
    return this.hoverable(row, `repo:${k}`)
      .child(h_flex().flex_none().gap(5).items_center().text_size(11).children(this.syncBadges(t, q)));
  }

  // ---------- 選中 repo ----------
  header(t, repo, st, q) {
    const branch = st?.branch ?? (st && !st.error ? null : q?.branch);
    const ahead = st?.ahead ?? q?.ahead ?? 0, behind = st?.behind ?? q?.behind ?? 0;
    const upstream = st ? st.upstream : q?.upstream;
    const pushTip = !upstream ? "發布分支到遠端" : ahead ? `push ${ahead} 個 commit` : "push";
    return v_flex().px(10).pt(10).pb(4).gap(6)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(repo.name))
        // 只有自己按的重新整理（或第一次讀取）才轉圈，背景輪詢不轉，免得每 6 秒閃一下
        .child(this.iconButton(t, "gp-refresh", ICON("refresh"), "重新整理", (cx) => { this.manual = true; this.refreshOne(repo, cx); },
          { spin: !!this.loadingDetail && (this.manual || !st) }))
        .child(this.iconButton(t, "gp-pull", ICON("arrow-down"), behind ? `pull（落後 ${behind}）` : "pull", (cx) => this.pull(cx, repo),
          { spin: !!this.running[keyOf(repo)], label: behind ? String(behind) : null, disabled: !upstream }))
        .child(this.iconButton(t, "gp-push", ICON("arrow-up"), pushTip, (cx) => this.startPush(cx),
          { spin: this.busy === "push", label: !upstream && branch ? "發布" : ahead ? String(ahead) : null, disabled: !!this.busy })))
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(h_flex().id("gp-branch").min_w(0).h(22).px(7).gap(4).items_center().rounded(6).bg(t.hover)
          .text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.selected)).tooltip("切換分支")
          .on_click(() => this.openSwitch(repo))
          .child(svg(CHROME("git-branch")).size(12).flex_none().text_color(t.muted))
          .child(div().min_w(0).truncate().child(branch ?? "detached HEAD"))
          .child(svg(CHROME("chevron-down")).size(10).flex_none().text_color(t.dim)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim)
          .child(!st && !q ? "" : !upstream ? (branch ? "還沒發布到遠端" : "") : ahead || behind
            ? [ahead ? `${ahead} 個未推送` : "", behind ? `落後 ${behind}` : ""].filter(Boolean).join(" · ")
            : "已和遠端同步")));
  }

  warning(t, st) {
    if (!st?.branch) return null;
    const blocked = BLOCKED.includes(st.branch);
    if (!blocked && !PROTECTED.includes(st.branch)) return null;
    const color = blocked ? (t.ansi1 ?? t.foreground) : (t.ansi3 ?? t.muted);
    return h_flex().mx(10).mb(4).gap(6).items_center().text_size(11).text_color(color)
      .child(svg(ICON("alert")).size(12).flex_none())
      .child(div().flex_1().min_w(0).child(blocked ? `${st.branch} 禁止 commit 和 push` : `在 ${st.branch} 上，commit／push 前會再確認`));
  }

  commitBox(t, st) {
    const message = this.msg.value().trim();
    const changes = st && !st.error ? [...st.unstaged, ...st.untracked].filter((f) => !isSensitive(f.path)) : [];
    const staged = st?.staged?.length ?? 0;
    const label = this.busy === "commit" ? "commit 中…"
      : staged ? `Commit（${staged} 個檔案）`
      : changes.length ? "暫存全部並 Commit" : "沒有改動";
    const enabled = !!st && !st.error && !this.busy && !!message && (staged > 0 || changes.length > 0);
    return v_flex().px(10).pb(6).gap(6)
      .child(div().rounded(7).border_1().border_color(t.input).bg(t.background).px(6).py(4).text_size(12.5)
        .child(Textarea.new(this.msg)))
      .child(h_flex().id("gp-commit").h(30).gap(6).items_center().justify_center().rounded(7).text_size(12.5).font_medium()
        .bg(enabled ? t.solid : t.hover).text_color(enabled ? t.solid_foreground : t.dim)
        .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)).on_click((_e, cx) => this.startCommit(cx)))
        .when(this.busy === "commit", (el) => el.child(svg(CHROME("spinner")).size(12).spin(900)))
        .child(label))
      .when(!message && (staged > 0 || changes.length > 0) && !this.busy, (el) => el.child(
        div().text_size(11).text_color(t.dim).child("輸入 commit 訊息後就能 commit")));
  }

  confirmBox(t) {
    const c = this.confirm;
    if (!c) return null;
    const mono = settings().font_family;
    return v_flex().mx(10).mb(8).p(10).gap(8).rounded(8).bg(t.surface).border_1().border_color(t.border)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(c.title))
      .child(div().text_size(12).text_color(t.muted).child(c.body))
      .when(!!c.lines?.length, (el) => el.child(v_flex().max_h(160).overflow_y_scrollbar().gap(1).p(6).rounded(6).bg(t.background)
        .text_size(11).when(typeof mono === "string", (el) => el.font_family(mono))
        .children(c.lines.map((l) => div().truncate().text_color(t.foreground).child(l)))))
      .child(h_flex().gap(6).justify_end()
        .child(h_flex().id("gp-confirm-no").h(26).px(10).items_center().rounded(6).text_size(12).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.confirm = null; cx.notify(); }).child("取消"))
        .child(h_flex().id("gp-confirm-yes").h(26).px(12).items_center().rounded(6).text_size(12).font_medium()
          .bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => c.run(cx)).child(c.yes)));
  }

  errorBox(t) {
    const e = this.error;
    if (!e) return null;
    const red = t.ansi1 ?? t.foreground;
    return v_flex().mx(10).mb(8).p(8).gap(4).rounded(8).bg(t.surface).border_1().border_color(red)
      .child(h_flex().gap(6).items_center()
        .child(svg(ICON("alert")).size(12).flex_none().text_color(red))
        .child(div().flex_1().min_w(0).text_size(12).font_semibold().text_color(red).child(e.title))
        .child(this.iconButton(t, "gp-error-close", CHROME("x"), "關閉", (cx) => { this.error = null; cx.notify(); })))
      .when(!!e.text, (el) => el.child(div().max_h(160).overflow_y_scrollbar().text_size(11).text_color(t.muted).child(e.text)));
  }

  statusLetter(t, code, sensitive) {
    if (sensitive) return svg(ICON("lock")).size(11).flex_none().text_color(t.ansi1 ?? t.foreground);
    const color = { M: t.ansi3, A: t.ansi2, D: t.ansi1, U: t.ansi1, R: t.ansi4, C: t.ansi4, T: t.ansi3 }[code] ?? t.dim;
    // 和 VS Code 一樣：未追蹤顯示綠色 U，衝突顯示紅色 !
    const shown = code === "?" ? "U" : code === "U" ? "!" : code;
    return div().w(12).flex_none().text_size(11).font_semibold().text_color(code === "?" ? (t.ansi2 ?? t.dim) : color ?? t.dim).child(shown);
  }

  fileRow(t, f, section) {
    const sensitive = isSensitive(f.path);
    const name = f.path.split("/").pop();
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    const key = `${section}:${f.path}`;
    const hovered = this.hover === `file:${key}`;
    const armed = this.armed?.key === key && Date.now() - this.armed.at <= ARM_MS;
    const mode = section === "staged" ? "staged" : section === "untracked" ? "untracked" : "unstaged";
    const tip = `${CODE[f.code] ?? f.code}${sensitive ? "・敏感檔案，不能暫存" : ""}${this.times[f.path] ? `・${ago(this.times[f.path])}` : ""}`;
    const row = h_flex().id(`gp-file-${key}`).h(26).pl(24).pr(6).gap(6).flex_none().items_center().rounded(7).text_size(12.5)
      .hover((s) => s.bg(t.hover)).cursor_pointer().tooltip(`${f.path}\n${tip}`)
      .on_click(() => this.openDiff(f, mode))
      .child(div().flex_initial().min_w(30).truncate().text_color(t.foreground).when(f.code === "D", (el) => el.line_through())
        .child(f.orig ? `${f.orig.split("/").pop()} → ${name}` : name))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir));
    if (hovered || armed) {
      const actions = [];
      if (section === "staged") actions.push(this.iconButton(t, `gp-u-${key}`, CHROME("minus"), "取消暫存", (cx) => this.unstage(cx, [f])));
      else if (section === "conflicts") actions.push(this.iconButton(t, `gp-s-${key}`, CHROME("check"), "標記已解決（暫存）", (cx) => this.stage(cx, [f])));
      else {
        actions.push(this.iconButton(t, `gp-d-${key}`, section === "untracked" ? ICON("trash") : ICON("undo"),
          section === "untracked" ? "刪除這個檔案" : "捨棄改動", (cx) => this.discard(cx, key, [f], section === "untracked"), { armed, danger: true }));
        if (!sensitive) actions.push(this.iconButton(t, `gp-s-${key}`, CHROME("plus"), "暫存", (cx) => this.stage(cx, [f])));
      }
      return this.hoverable(row, `file:${key}`).children(actions);
    }
    return this.hoverable(row, `file:${key}`)
      .child(div().flex_none().text_size(10.5).text_color(t.dim).child(this.times[f.path] ? ago(this.times[f.path]) : ""))
      .child(this.statusLetter(t, f.code, sensitive));
  }

  section(t, id, title, files, actions) {
    if (!files.length) return [];
    const folded = this.folded.has(`sec:${id}`);
    const hovered = this.hover === `sec:${id}`;
    const head = h_flex().id(`gp-sec-${id}`).h(26).px(6).gap(5).flex_none().items_center().rounded(7)
      .text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        folded ? this.folded.delete(`sec:${id}`) : this.folded.add(`sec:${id}`);
        localStorage.setItem("folded", JSON.stringify([...this.folded]));
        cx.notify();
      })
      .child(svg(CHROME(folded ? "chevron-right" : "chevron-down")).size(11).flex_none().text_color(t.dim))
      .child(div().flex_1().font_medium().child(title))
      .when(hovered, (el) => el.children(actions))
      .child(div().min_w(18).h(16).px(5).flex_none().flex().items_center().justify_center().rounded(8).bg(t.hover)
        .text_size(10.5).text_color(t.muted).child(String(new Set(files.map((f) => f.path)).size)));
    return [this.hoverable(head, `sec:${id}`), ...(folded ? [] : files.map((f) => this.fileRow(t, f, id)))];
  }

  fileList(t, st) {
    if (!st) return [div().px(10).py(6).text_size(12).text_color(t.dim).child("讀取中…")];
    if (st.error) return [div().px(10).py(6).text_size(12).text_color(t.ansi1 ?? t.foreground).child(`讀不到狀態：${st.error}`)];
    const empty = !st.staged.length && !st.unstaged.length && !st.untracked.length && !st.conflicts.length;
    const armedAll = (k) => this.armed?.key === k && Date.now() - this.armed.at <= ARM_MS;
    return [
      ...(st.operation ? [h_flex().mx(4).mb(4).p(8).gap(6).rounded(7).bg(t.surface).text_size(11.5).text_color(t.ansi3 ?? t.foreground)
        .child(svg(ICON("alert")).size(12).flex_none()).child(`正在${st.operation}中：請在終端機完成或中止後再 commit`)] : []),
      ...(empty ? [h_flex().h(60).justify_center().items_center().gap(6).text_size(12).text_color(t.dim)
        .child(svg(CHROME("circle-check")).size(14)).child("沒有改動")] : []),
      ...this.section(t, "conflicts", "衝突", st.conflicts, []),
      ...this.section(t, "staged", "已暫存", st.staged, [
        this.iconButton(t, "gp-unstage-all", CHROME("minus"), "全部取消暫存", (cx) => this.unstage(cx, st.staged)),
      ]),
      ...this.section(t, "unstaged", "變更", st.unstaged, [
        this.iconButton(t, "gp-discard-all", ICON("undo"), "全部捨棄", (cx) => this.discard(cx, "all:unstaged", st.unstaged, false),
          { armed: armedAll("all:unstaged"), danger: true }),
        this.iconButton(t, "gp-stage-all", CHROME("plus"), "全部暫存", (cx) => this.stage(cx, st.unstaged)),
      ]),
      ...this.section(t, "untracked", "未追蹤", st.untracked, [
        this.iconButton(t, "gp-stage-all-new", CHROME("plus"), "全部暫存", (cx) => this.stage(cx, st.untracked)),
      ]),
    ];
  }

  repoListHeight() {
    const groups = new Set(this.repos.map((r) => r.spaceId));
    let h = 12;
    for (const id of groups) {
      h += 25;
      if (!this.folded.has(id)) h += this.repos.filter((r) => r.spaceId === id).length * 29;
    }
    return this.repos.length ? h : 40;
  }

  render(cx) {
    const t = theme();
    const repo = this.repo();
    const st = repo ? this.st : null;
    const q = repo ? this.quick[keyOf(repo)] : null;
    const listMax = Math.max(120, Math.round(this.height * 0.4));
    const root = v_flex().id("git-panel").size_full().min_h(0).bg(t.chrome).text_size(13)
      .on_size_change((size, cx) => { this.height = size.height / (settings().zoom || 1); cx.notify(); });
    return root
      // 捲動區會撐滿給它的高度，所以用列數算出實際需要的高度（標題 24、repo 28、間距 1、上下 12）
      .child(v_flex().id("gp-repos").flex_none().h(Math.min(listMax, this.repoListHeight())).px(6).pt(6).pb(6).gap(1).overflow_y_scrollbar()
        .children(this.repoList(t)))
      .child(div().h(1).flex_none().mx(10).bg(t.border))
      .when(!repo, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child("選一個 repo 來看它的改動")))
      .when(!!repo, (el) => el
        .child(this.header(t, repo, st, q))
        .child(this.warning(t, st) ?? div())
        .child(this.commitBox(t, st))
        .child(this.confirmBox(t) ?? div())
        .child(this.errorBox(t) ?? div())
        .child(v_flex().id("gp-files").flex_1().min_h(0).px(6).pb(8).gap(1).overflow_y_scrollbar()
          .children(this.fileList(t, st))));
  }
}
