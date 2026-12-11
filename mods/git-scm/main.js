// 「變更」分頁：像 VS Code 原始碼控制那樣逐檔暫存、commit、push。
// 防護：git-scm.local.json 列出的分支不能 commit/push；main/master 先警告；敏感檔案（.env、*.pem…）不能暫存或 commit；
// 不提供 --no-verify 和 force push。
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { theme, run, checking, window, shared, setShared, panes, spaces, notify, settings, nextCommand, readTextFile, appHome } from "herdr";
import { git, findRepos, loadStatus, isSensitive, CODE, ago, mtimes } from "./git.js";

const PROTECTED = ["main", "master"];
// 禁止 commit/push 的分支：每台電腦自己設定，放在 ~/.config/herdr-app/git-scm.local.json
// （不進 git repo），例如 { "blocked": ["release"] }。沒有這個檔案就不擋任何分支。
let BLOCKED = [];
const ARM_MS = 4000; // 捨棄要在幾毫秒內按第二次

const repoKey = (r) => (r ? `${r.machine ?? ""}:${r.path}` : "");

export default class GitScm extends View {
  init(_props, cx) {
    cx.spawn(async (cx) => {
      try {
        const local = JSON.parse(await readTextFile(`${appHome()}/git-scm.local.json`));
        if (Array.isArray(local?.blocked)) BLOCKED = local.blocked.filter((b) => typeof b === "string");
      } catch {}
      cx.notify();
    });
    this.repos = [];
    this.repo = null;          // 目前選的 repo
    this.st = null;            // loadStatus 結果
    this.times = {};           // path → mtime
    this.picker = false;       // repo 下拉選單開著
    this.busy = null;          // 正在跑的動作說明
    this.output = null;        // { title, text, level } 最近一次動作的結果
    this.confirm = null;       // 面板內確認框 { title, body, lines, yes, run }
    this.armed = null;         // { key, at }：捨棄第一次按下
    this.folded = {};
    this.loading = false;
    this.msg = TextareaState.new({ placeholder: "commit 訊息（必填）", rows: 3 });
    this.msg.set_auto_grow(3, 8);
    this.msg.on("change", (_e, cx) => cx.notify()); // Commit 按鈕跟著訊息有沒有填變化
    if (checking()) return;
    this.reloadRepos(cx);
    // git-branches 點 repo 時：setShared("git-scm.repo") 後送 git-scm.show
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "show") { this.pickRepo(); this.refresh(cx); cx.notify(); }
      }
    });
    cx.timer.every(4000, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    cx.timer.every(20000, (cx) => {
      if (window()?.visible === false) return;
      this.reloadRepos(cx);
    });
  }

  // ---------- 資料 ----------
  reloadRepos(cx) {
    cx.spawn(async (cx) => {
      this.repos = await findRepos();
      this.pickRepo();
      this.refresh(cx);
      cx.notify();
    });
  }

  // 選 repo：git-branches 指定的 > 目前選的 > 目前 space 第一個 > 任何第一個
  pickRepo() {
    const want = shared("git-scm.repo");
    const find = (k) => this.repos.find((r) => repoKey(r) === k);
    const next = (want && find(`${want.machine ?? ""}:${want.path}`))
      || (this.repo && find(repoKey(this.repo)))
      || this.repos.find((r) => r.active)
      || this.repos[0] || null;
    if (repoKey(next) !== repoKey(this.repo)) {
      this.repo = next;
      this.st = null;
      this.times = {};
      this.confirm = null;
      this.output = null;
    }
  }

  refresh(cx) {
    if (!this.repo || this.loading) return;
    this.loading = true;
    const repo = this.repo;
    cx.spawn(async (cx) => {
      const st = await loadStatus(repo);
      if (repoKey(repo) === repoKey(this.repo)) {
        this.st = st;
        if (!st.error) {
          const all = [...st.staged, ...st.unstaged, ...st.untracked, ...st.conflicts].map((f) => f.path);
          const uniq = [...new Set(all)];
          const ts = await mtimes(repo, uniq);
          this.times = Object.fromEntries(uniq.map((p, i) => [p, ts[i]]));
          setShared("git-scm.count", st.staged.length + new Set([...st.unstaged, ...st.untracked, ...st.conflicts].map((f) => f.path)).size);
        }
      }
      this.loading = false;
      cx.notify();
    });
  }

  // 動作做完：重新整理自己和 Git 分支頁
  async act(cx, label, fn) {
    if (this.busy) return;
    this.busy = label;
    this.confirm = null;
    this.armed = null;
    cx.notify();
    try {
      await fn();
    } finally {
      this.busy = null;
      this.loading = false;
      run("git-branches.refresh");
      this.refresh(cx);
      cx.notify();
    }
  }

  fail(title, r) {
    const text = (r.err || r.out || "").trim() || `git 結束碼 ${r.code}`;
    this.output = { title, text: text.split("\n").slice(-40).join("\n"), level: "error" };
  }

  // ---------- 暫存 ----------
  stage(cx, files) {
    const ok = files.filter((f) => !isSensitive(f.path));
    if (ok.length === 0) return;
    cx.spawn(async (cx) => this.act(cx, "暫存中…", async () => {
      const r = await git(this.repo, ["--literal-pathspecs", "add", "-A", "--", ...ok.map((f) => f.path)]);
      if (!r.ok) this.fail("暫存失敗", r);
    }));
  }

  unstage(cx, files) {
    if (files.length === 0) return;
    const paths = [...new Set(files.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])))];
    cx.spawn(async (cx) => this.act(cx, "取消暫存中…", async () => {
      const args = this.st?.hasHead
        ? ["--literal-pathspecs", "restore", "--staged", "--", ...paths]
        : ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--", ...paths]; // 還沒有任何 commit
      const r = await git(this.repo, args);
      if (!r.ok) this.fail("取消暫存失敗", r);
    }));
  }

  // 捨棄：改過的檔案還原工作區（已暫存的部分保留），未追蹤的檔案刪除。要按兩次
  discard(cx, key, files, untracked) {
    if (!this.armed || this.armed.key !== key || Date.now() - this.armed.at > ARM_MS) {
      this.armed = { key, at: Date.now() };
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => this.act(cx, "捨棄中…", async () => {
      const paths = files.map((f) => f.path);
      const r = untracked
        ? await git(this.repo, ["--literal-pathspecs", "clean", "-f", "-q", "--", ...paths])
        : await git(this.repo, ["--literal-pathspecs", "restore", "--worktree", "--", ...paths]);
      if (!r.ok) this.fail("捨棄失敗", r);
    }));
  }

  // ---------- commit ----------
  branchGuard(action) {
    const b = this.st?.branch;
    if (b && BLOCKED.includes(b)) {
      this.output = { title: `不能在 ${b} 上${action}`, text: `這台電腦的設定（git-scm.local.json）禁止在 ${b} 上 commit 或 push。請切到其他分支。`, level: "error" };
      return false;
    }
    return true;
  }

  startCommit(cx) {
    const st = this.st;
    const message = this.msg.value().trim();
    if (!st || !message || this.busy) return;
    this.output = null;
    if (!this.branchGuard("commit")) return cx.notify();
    if (st.operation) {
      this.output = { title: `正在${st.operation}中`, text: `先在終端機完成或中止${st.operation}，再回來 commit。`, level: "error" };
      return cx.notify();
    }
    if (st.conflicts.length) {
      this.output = { title: "還有衝突沒解決", text: st.conflicts.map((f) => f.path).join("\n"), level: "error" };
      return cx.notify();
    }
    const badStaged = st.staged.filter((f) => isSensitive(f.path));
    if (badStaged.length) {
      this.output = { title: "已暫存的檔案裡有敏感檔案", text: `規範禁止 commit 這些檔案，請先取消暫存：\n${badStaged.map((f) => f.path).join("\n")}`, level: "error" };
      return cx.notify();
    }
    const steps = [];
    // 沒有暫存任何檔案：問要不要全部暫存（不含敏感檔案）
    if (st.staged.length === 0) {
      const all = [...st.unstaged, ...st.untracked].filter((f) => !isSensitive(f.path));
      if (all.length === 0) {
        this.output = { title: "沒有可以 commit 的改動", text: "", level: "info" };
        return cx.notify();
      }
      steps.push({
        title: "沒有已暫存的檔案",
        body: `要把 ${new Set(all.map((f) => f.path)).size} 個改動全部暫存，再 commit 嗎？（敏感檔案不會被暫存）`,
        yes: "全部暫存並 commit",
        stageAll: all,
      });
    }
    if (st.branch && PROTECTED.includes(st.branch)) {
      steps.push({
        title: `你在 ${st.branch} 上 commit`,
        body: `團隊流程是從 ${st.branch} 開分支再開 PR。確定要直接 commit 到 ${st.branch} 嗎？`,
        yes: `commit 到 ${st.branch}`,
      });
    }
    this.runSteps(cx, steps, () => this.doCommit(cx, message));
  }

  // 依序顯示確認框，全部按確定才執行 done
  runSteps(cx, steps, done) {
    if (steps.length === 0) return done();
    const [step, ...rest] = steps;
    this.confirm = {
      ...step,
      run: (cx) => {
        this.confirm = null;
        if (step.stageAll) this.pendingStage = step.stageAll;
        this.runSteps(cx, rest, done);
        cx.notify();
      },
    };
    cx.notify();
  }

  doCommit(cx, message) {
    const stageFirst = this.pendingStage;
    this.pendingStage = null;
    cx.spawn(async (cx) => this.act(cx, "commit 中…（如果有 commit 前檢查會比較久）", async () => {
      if (stageFirst) {
        const a = await git(this.repo, ["--literal-pathspecs", "add", "-A", "--", ...stageFirst.map((f) => f.path)]);
        if (!a.ok) return this.fail("暫存失敗", a);
      }
      // commit 前檢查（例如 husky 跑測試）可能跑很久：給 10 分鐘
      const r = await git(this.repo, ["commit", "-m", message], 600000);
      if (r.ok) {
        this.msg.set_value("");
        const first = r.out.trim().split("\n")[0];
        this.output = { title: "commit 完成", text: first, level: "success" };
        notify({ title: `${this.repo.name}：commit 完成`, body: first, level: "success" });
      } else {
        this.fail("commit 失敗（訊息已保留）", r);
      }
    }));
  }

  // ---------- push / pull ----------
  startPush(cx) {
    const st = this.st;
    if (!st || this.busy) return;
    this.output = null;
    if (!this.branchGuard("push")) return cx.notify();
    if (!st.branch) {
      this.output = { title: "目前不在任何分支上（detached HEAD）", text: "先切到一個分支再 push。", level: "error" };
      return cx.notify();
    }
    cx.spawn(async (cx) => {
      // 要推上去的 commit 清單
      const range = st.upstream ? "@{u}..HEAD" : "HEAD";
      const log = await git(this.repo, ["log", "--oneline", "--no-decorate", "-n", "30", range]);
      const lines = log.ok ? log.out.trim().split("\n").filter(Boolean) : [];
      let remote = "origin";
      if (!st.upstream) {
        const rem = await git(this.repo, ["remote"]);
        const names = rem.ok ? rem.out.trim().split("\n").filter(Boolean) : [];
        if (names.length === 0) {
          this.output = { title: "這個 repo 沒有設定遠端", text: "", level: "error" };
          return cx.notify();
        }
        remote = names.includes("origin") ? "origin" : names[0];
      }
      const target = st.upstream ?? `${remote}/${st.branch}（新分支，會一併設定追蹤）`;
      const steps = [];
      if (PROTECTED.includes(st.branch)) {
        steps.push({
          title: `你要直接 push 到 ${st.branch}`,
          body: `團隊流程是從 ${st.branch} 開分支再開 PR。確定要直接 push 到 ${st.branch} 嗎？`,
          yes: `push 到 ${st.branch}`,
        });
      }
      steps.push({
        title: `推送到 ${target}`,
        body: st.upstream
          ? (st.ahead ? `會推送這 ${st.ahead} 個 commit：` : "沒有新的 commit 要推送。")
          : "這個分支還沒在遠端，會推送目前所有的 commit（最多列 30 個）：",
        lines: st.upstream && !st.ahead ? [] : lines,
        yes: "確認推送",
      });
      if (st.upstream && st.ahead === 0) {
        this.output = { title: "沒有要推送的 commit", text: "", level: "info" };
        return cx.notify();
      }
      this.runSteps(cx, steps, () => this.doPush(cx, st.upstream ? null : remote));
    });
  }

  doPush(cx, newRemote) {
    cx.spawn(async (cx) => this.act(cx, "push 中…", async () => {
      const args = newRemote ? ["push", "-u", newRemote, "HEAD"] : ["push"];
      const r = await git(this.repo, args, 180000);
      if (r.ok) {
        this.output = { title: "push 完成", text: (r.err || r.out).trim().split("\n").slice(-3).join("\n"), level: "success" };
        notify({ title: `${this.repo.name}：push 完成`, level: "success" });
      } else {
        const t = (r.err || r.out);
        this.fail(/rejected|non-fast-forward|fetch first/.test(t) ? "push 被拒絕：遠端有你沒有的 commit，先 pull 再 push" : "push 失敗", r);
      }
    }));
  }

  pull(cx) {
    if (this.busy) return;
    this.output = null;
    cx.spawn(async (cx) => this.act(cx, "pull 中…", async () => {
      const r = await git(this.repo, ["pull", "--ff-only"], 180000);
      if (r.ok) this.output = { title: "pull 完成", text: r.out.trim().split("\n").pop() ?? "", level: "success" };
      else this.fail("pull 失敗（只接受快轉）", r);
    }));
  }

  // ---------- diff 窗格 ----------
  openDiff(f, mode) {
    setShared("git-diff.target", {
      repo: this.repo.path, machine: this.repo.machine, name: this.repo.name,
      path: f.path, orig: f.orig ?? null, mode, at: Date.now(),
    });
    // 目前 tab 已經有 diff 窗格就換內容，沒有才開新的
    const space = spaces().find((s) => s.active);
    const tab = space?.tabs.find((t) => t.active);
    const existing = panes().find((p) => p.mod === "git-diff" && p.tab === tab?.id);
    if (existing) run("git-diff.show");
    else run("pane.split", { direction: "right", mod: "git-diff" });
  }

  // ---------- 畫面 ----------
  icon(t, id, label, title, onClick, opts = {}) {
    return div().id(id).px(5).rounded(4).text_size(12).cursor_pointer()
      .text_color(opts.danger ? (t.ansi1 ?? t.foreground) : t.muted)
      .when(!!opts.armed, (el) => el.bg(t.ansi1 ?? t.accent).text_color(t.solid_foreground))
      .hover((s) => s.bg(opts.armed ? (t.ansi1 ?? t.accent) : t.raised).text_color(opts.armed ? t.solid_foreground : t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(opts.armed ? "確定？" : label);
  }

  fileRow(t, f, section) {
    const sensitive = isSensitive(f.path);
    const name = f.path.split("/").pop();
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    const key = `${section}:${f.path}`;
    const armed = this.armed?.key === key && Date.now() - this.armed.at <= ARM_MS;
    const actions = [];
    if (section === "staged") {
      actions.push(this.icon(t, `u-${key}`, "−", "取消暫存", (cx) => this.unstage(cx, [f])));
    } else if (section !== "conflicts") {
      actions.push(this.icon(t, `d-${key}`, "↶", "捨棄", (cx) => this.discard(cx, key, [f], section === "untracked"), { armed, danger: true }));
      if (!sensitive) actions.push(this.icon(t, `s-${key}`, "+", "暫存", (cx) => this.stage(cx, [f])));
    } else {
      actions.push(this.icon(t, `s-${key}`, "+", "標記已解決", (cx) => this.stage(cx, [f])));
    }
    return h_flex().id(`row-${key}`).gap(6).pl(18).pr(6).py(3).rounded(4).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openDiff(f, section === "staged" ? "staged" : section === "untracked" ? "untracked" : "unstaged"))
      .child(div().w(30).flex_shrink_0().text_size(10).text_color(sensitive ? (t.ansi1 ?? t.dim) : t.dim)
        .child(sensitive ? "敏感" : CODE[f.code] ?? f.code))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center().text_size(12)
        .child(div().flex_shrink_0().max_w("75%").truncate().text_color(t.foreground)
          .child(f.orig ? `${f.orig.split("/").pop()} → ${name}` : name))
        .when(dir.length > 0, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(dir))))
      .child(div().flex_shrink_0().whitespace_nowrap().text_size(10).text_color(t.dim)
        .child(armed ? "" : (this.times[f.path] == null ? "" : ago(this.times[f.path]))))
      .children(actions);
  }

  section(t, id, title, files, headerActions) {
    if (files.length === 0) return null;
    const folded = !!this.folded[id];
    return v_flex().gap(1)
      .child(h_flex().id(`sec-${id}`).gap(4).px(6).py(3).items_center().cursor_pointer().rounded(4)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.folded[id] = !folded; cx.notify(); })
        .child(div().w(12).text_size(10).text_color(t.dim).child(folded ? "▸" : "▾"))
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(`${title}（${files.length}）`))
        .children(headerActions))
      .when(!folded, (el) => el.children(files.map((f) => this.fileRow(t, f, id))));
  }

  button(t, id, label, primary, enabled, onClick) {
    return h_flex().id(id).h(28).px(10).items_center().justify_center().rounded(6).text_size(12)
      .border_1().border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  render(cx) {
    const t = theme();
    const st = this.st;
    const repo = this.repo;

    const root = v_flex().size_full().bg(t.chrome).text_size(13).min_h(0);
    if (!repo) {
      return root.child(div().p(12).text_size(12).text_color(t.dim)
        .child(this.repos.length === 0 ? "找不到 git repo（讀取中或這個 space 沒有 repo）" : "讀取中…"));
    }

    // repo 選擇
    const picker = h_flex().id("repo-picker").mx(6).mt(6).px(8).py(5).gap(6).items_center().rounded(6)
      .border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.picker = !this.picker; cx.notify(); })
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(repo.name))
      .child(div().text_size(10).text_color(t.dim).child(this.picker ? "▴" : "▾"));

    const pickerList = this.picker ? v_flex().mx(6).p(4).gap(1).rounded(6).bg(t.popover).border_1().border_color(t.border)
      .children(this.repos.map((r) => h_flex().id(`pick-${repoKey(r)}`).px(8).py(4).gap(6).rounded(4).cursor_pointer()
        .when(repoKey(r) === repoKey(repo), (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          setShared("git-scm.repo", { path: r.path, machine: r.machine });
          this.picker = false;
          this.pickRepo();
          this.refresh(cx);
          cx.notify();
        })
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(r.name))
        .child(div().text_size(10).text_color(t.dim).child(r.spaceName)))) : null;

    // 分支列
    const branchLine = h_flex().px(12).pt(6).gap(6).items_center().text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(st?.branch ? t.foreground : t.dim)
        .child(st ? (st.branch ? `⎇ ${st.branch}` : "（detached HEAD）") : "讀取中…"))
      .when(!!st?.ahead, (el) => el.child(div().text_color(t.accent).child(`↑${st.ahead}`)))
      .when(!!st?.behind, (el) => el.child(div().text_color(t.ansi3 ?? t.muted).child(`↓${st.behind}`)))
      .when(!!st && !st.upstream && !!st.branch, (el) => el.child(div().text_size(10).text_color(t.dim).child("未發布")));

    const warn = st?.branch && BLOCKED.includes(st.branch)
      ? `⛔ ${st.branch} 是部署分支，不能 commit 或 push`
      : st?.branch && PROTECTED.includes(st.branch) ? `你在 ${st.branch} 上，commit/push 前會再確認` : null;

    const canCommit = !!st && !st.error && !this.busy && this.msg.value().trim().length > 0;
    const pushLabel = !st?.upstream ? "發布分支" : st?.ahead ? `Push ↑${st.ahead}` : "Push";

    const commitBox = v_flex().px(8).pt(8).gap(6)
      .child(div().rounded(6).border_1().border_color(t.input).bg(t.surface).p(4).text_size(12)
        .child(Textarea.new(this.msg)))
      .child(h_flex().gap(6)
        .child(div().flex_1().child(this.button(t, "commit", "Commit", true, canCommit, (cx) => this.startCommit(cx))))
        .child(this.button(t, "push", pushLabel, false, !!st && !st.error && !this.busy, (cx) => this.startPush(cx)))
        .child(this.button(t, "pull", st?.behind ? `Pull ↓${st.behind}` : "Pull", false, !!st?.upstream && !this.busy, (cx) => this.pull(cx))));

    // 面板內確認框
    const confirmBox = this.confirm ? v_flex().mx(8).mt(8).p(10).gap(6).rounded(6).bg(t.popover)
      .border_1().border_color(t.ansi3 ?? t.border)
      .child(div().font_semibold().text_size(12).text_color(t.foreground).child(this.confirm.title))
      .child(div().text_size(12).text_color(t.muted).child(this.confirm.body))
      .when(!!this.confirm.lines?.length, (el) => el.child(v_flex().gap(1).p(6).rounded(4).bg(t.background)
        .text_size(11).when(typeof settings().font_family === "string", (el) => el.font_family(settings().font_family))
        .children(this.confirm.lines.map((l) => div().truncate().text_color(t.foreground).child(l)))))
      .child(h_flex().gap(6).justify_end()
        .child(this.button(t, "confirm-no", "取消", false, true, (cx) => { this.confirm = null; this.pendingStage = null; cx.notify(); }))
        .child(this.button(t, "confirm-yes", this.confirm.yes, true, true, (cx) => this.confirm.run(cx)))) : null;

    const outputBox = this.output ? v_flex().mx(8).mt(8).p(8).gap(4).rounded(6)
      .bg(t.surface).border_1()
      .border_color(this.output.level === "error" ? (t.ansi1 ?? t.border) : this.output.level === "success" ? (t.ansi2 ?? t.border) : t.border)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().font_semibold().text_size(12)
          .text_color(this.output.level === "error" ? (t.ansi1 ?? t.foreground) : t.foreground).child(this.output.title))
        .child(div().id("out-close").px(4).rounded(4).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.output = null; cx.notify(); }).child("×")))
      .when(!!this.output.text, (el) => el.child(div().max_h(180).overflow_y_scrollbar().text_size(11)
        .text_color(t.muted).child(this.output.text))) : null;

    let lists;
    if (!st) lists = div().p(12).text_size(12).text_color(t.dim).child("讀取中…");
    else if (st.error) lists = div().p(12).text_size(12).text_color(t.ansi1 ?? t.foreground).child(`讀不到狀態：${st.error}`);
    else {
      const unstagedAll = [...st.unstaged];
      const empty = !st.staged.length && !st.unstaged.length && !st.untracked.length && !st.conflicts.length;
      lists = v_flex().px(4).pt(8).gap(6)
        .when(!!st.operation, (el) => el.child(div().mx(4).p(6).rounded(4).text_size(11).bg(t.surface)
          .text_color(t.ansi3 ?? t.foreground).child(`正在${st.operation}中：請在終端機完成或中止後再 commit`)))
        .when(empty, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("沒有改動")))
        .children([
          this.section(t, "conflicts", "衝突", st.conflicts, []),
          this.section(t, "staged", "已暫存", st.staged, [
            this.icon(t, "unstage-all", "−", "全部取消暫存", (cx) => this.unstage(cx, st.staged)),
          ]),
          this.section(t, "unstaged", "變更", unstagedAll, [
            this.icon(t, "discard-all-changes", "↶", "全部捨棄", (cx) => this.discard(cx, "all:unstaged", unstagedAll, false),
              { armed: this.armed?.key === "all:unstaged" && Date.now() - this.armed.at <= ARM_MS, danger: true }),
            this.icon(t, "stage-all-changes", "+", "全部暫存", (cx) => this.stage(cx, unstagedAll)),
          ]),
          this.section(t, "untracked", "未追蹤", st.untracked, [
            this.icon(t, "stage-all-untracked", "+", "全部暫存", (cx) => this.stage(cx, st.untracked)),
          ]),
        ].filter(Boolean));
    }

    return root
      .child(picker)
      .when(!!pickerList, (el) => el.child(pickerList))
      .child(branchLine)
      .when(!!warn, (el) => el.child(div().px(12).pt(2).text_size(11)
        .text_color(st?.branch && BLOCKED.includes(st.branch) ? (t.ansi1 ?? t.foreground) : (t.ansi3 ?? t.dim)).child(warn)))
      .child(commitBox)
      .when(!!this.busy, (el) => el.child(div().px(12).pt(6).text_size(11).text_color(t.accent).child(this.busy)))
      .when(!!confirmBox, (el) => el.child(confirmBox))
      .when(!!outputBox, (el) => el.child(outputBox))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().pb(8).child(lists));
  }
}
