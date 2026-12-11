import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, spaces, panes, home, theme, run, checking, window, notify, openOverlay, nextCommand, props, setShared } from "herdr";

// git status --porcelain=v2 --branch --untracked-files=no
// 只算改過的已追蹤檔案（1 一般、2 改名/複製、u 衝突），不算未追蹤的新檔案
function parseStatus(stdout) {
  const info = { branch: null, ahead: 0, behind: 0, dirty: 0, empty: false };
  for (const line of stdout.split("\n")) {
    if (line === "# branch.oid (initial)") {
      info.empty = true; // 還沒有任何 commit
    } else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      info.branch = head === "(detached)" ? "（detached）" : head;
    } else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+) -(\d+)/);
      if (m) { info.ahead = Number(m[1]); info.behind = Number(m[2]); }
    } else if (/^[12u] /.test(line)) {
      info.dirty += 1;
    }
  }
  return info;
}

async function repoStatus(cwd, on) {
  try {
    const r = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=no"], {
      cwd, on, timeout: 5000,
    });
    return r.code === 0 ? parseStatus(r.stdout) : null;
  } catch {
    return null;
  }
}

// 往下找一層有 .git 的子資料夾（.git 是資料夾或檔案都算，worktree 的 .git 是檔案）
async function childRepos(cwd, on) {
  try {
    const r = await exec("sh", ["-c", 'for d in */; do [ -e "$d.git" ] && printf "%s\\n" "${d%/}"; done'], {
      cwd, on, timeout: 5000,
    });
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

const join = (a, b) => (a.endsWith("/") ? a + b : `${a}/${b}`);
const base = (p) => p.replace(/\/+$/, "").split("/").pop();

async function topLevel(cwd, on) {
  try {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 5000 });
    return r.code === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

// 這個 space 要看哪些目錄：所有 tab 裡終端機目前所在的目錄；都沒有時用 space 的 folder（家目錄除外）
function rootsOf(space) {
  const tabIds = new Set(space.tabs.map((t) => t.id));
  const roots = new Set(panes().filter((p) => tabIds.has(p.tab) && p.cwd).map((p) => p.cwd));
  if (roots.size === 0 && space.folder && space.folder !== home()) roots.add(space.folder);
  return [...roots];
}

export default class GitBranches extends View {
  init(_props, cx) {
    // repos[spaceId] = [{ path, name, status }]
    this.repos = {};
    this.folded = {};
    this.busy = false;
    this.running = {};     // path → "pull" | "discard"，執行中的動作
    if (checking()) return;
    // git-discard 對話框捨棄完會執行 git-branches.refresh
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "refresh") { this.busy = false; this.refresh(cx); }
      }
    });
    this.refresh(cx);
    cx.timer.every(5000, (cx) => {
      if (window()?.visible === false) return; // 視窗隱藏時不輪詢
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const next = {};
      await Promise.all(spaces().map(async (s) => {
        // 終端機在 repo 裡 → 那個 repo；另外一律往下一層找子 repo（一個資料夾管多個專案）
        const found = await Promise.all(rootsOf(s).map(async (root) => {
          const top = await topLevel(root, s.machine);
          const kids = (await childRepos(root, s.machine)).map((name) => join(root, name));
          return { top, kids };
        }));
        const kidPaths = new Set(found.flatMap((f) => f.kids));
        const tops = new Set(found.map((f) => f.top).filter(Boolean));
        const paths = [...new Set([...tops, ...kidPaths])].sort();
        const list = await Promise.all(paths.map(async (path) => ({
          path, name: base(path), machine: s.machine, status: await repoStatus(path, s.machine),
        })));
        // 外層 repo 沒有任何 commit、底下又有子 repo 時，只是拿來裝專案的資料夾，不列出
        next[s.id] = kidPaths.size > 0
          ? list.filter((r) => !(tops.has(r.path) && !kidPaths.has(r.path) && r.status?.empty))
          : list;
      }));
      this.repos = next;
      this.busy = false;
      cx.notify();
    });
  }

  // git pull --ff-only：只在能快轉時更新，有分歧就停下來回報
  pull(repo, cx) {
    if (this.running[repo.path]) return;
    this.running[repo.path] = "pull";
    cx.notify();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("git", ["pull", "--ff-only"], { cwd: repo.path, on: repo.machine, timeout: 120000 });
      } catch (e) {
        r = { code: -1, stdout: "", stderr: String(e) };
      }
      delete this.running[repo.path];
      const out = (r.stderr || r.stdout).trim().split("\n").slice(-3).join("\n");
      if (r.code === 0) {
        notify({ title: `${repo.name}：pull 完成`, body: r.stdout.trim().split("\n").pop(), level: "success" });
      } else {
        notify({ title: `${repo.name}：pull 失敗`, body: out, level: "error", timeout: 10000 });
      }
      this.busy = false;
      this.refresh(cx);
    });
  }

  // 列出改過的已追蹤檔案，開 git-discard 對話框讓使用者逐一勾選
  askDiscard(repo, cx) {
    if (this.running[repo.path]) return;
    cx.spawn(async (cx) => {
      let raw = "";
      try {
        const r = await exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=no"], {
          cwd: repo.path, on: repo.machine, timeout: 5000,
        });
        raw = r.code === 0 ? r.stdout : "";
      } catch {}
      // -z：每筆「XY 路徑\0」；改名或複製後面再接一筆原本的路徑
      const parts = raw.split("\0");
      const files = [];
      for (let i = 0; i < parts.length; i++) {
        const e = parts[i];
        if (e.length < 4) continue;
        const code = e.slice(0, 2);
        const f = { code, path: e.slice(3) };
        if (code[0] === "R" || code[0] === "C") {
          const orig = parts[++i];
          if (code[0] === "R") f.orig = orig; // 複製的原檔沒變，不用還原
        }
        files.push(f);
      }
      if (files.length === 0) {
        notify({ title: `${repo.name}：沒有可捨棄的改動`, level: "info" });
        return;
      }
      openOverlay({
        mod: "git-discard",
        kind: "dialog",
        width: 980,
        height: 620,
        props: { name: repo.name, path: repo.path, machine: repo.machine, files },
      });
    });
  }

  button(t, id, label, onClick) {
    return div().id(id).px(6).rounded(4).text_size(11)
      .border_1().border_color(t.border).text_color(t.muted)
      .hover((st) => st.bg(t.raised).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  actionsOf(t, repo) {
    if (!repo?.status) return [];
    const running = this.running[repo.path];
    if (running) {
      return [div().text_size(11).text_color(t.dim)
        .child("pull 中…")];
    }
    const out = [this.button(t, `pull-${repo.path}`, "pull", (cx) => this.pull(repo, cx))];
    if (repo.status.dirty) out.push(this.button(t, `discard-${repo.path}`, "捨棄", (cx) => this.askDiscard(repo, cx)));
    return out;
  }

  badges(t, g) {
    const out = [];
    if (g?.ahead) out.push(div().text_color(t.accent).child(`↑${g.ahead}`));
    if (g?.behind) out.push(div().text_color(t.ansi3 ?? t.muted).child(`↓${g.behind}`));
    if (g?.dirty) out.push(div().text_color(t.ansi1 ?? t.muted).child(`●${g.dirty}`));
    return out;
  }

  branchLine(t, branch, g, empty, repo) {
    return h_flex().gap(6).items_center().text_size(12)
      .child(div().flex_1().truncate().text_color(branch ? t.foreground : t.dim)
        .child(branch ? `⎇ ${branch}` : empty))
      .children(this.badges(t, g))
      .children(this.actionsOf(t, repo));
  }

  render(cx) {
    const t = theme();
    const rows = spaces().map((s) => {
      const repos = this.repos[s.id];
      const single = repos?.length === 1 ? repos[0] : null;
      const multi = (repos?.length ?? 0) > 1;
      const folded = !!this.folded[s.id];

      const head = h_flex().gap(4).items_center()
        .when(multi, (el) => el.child(
          div().id(`gb-fold-${s.id}`).w(14).text_color(t.dim).text_size(11)
            .child(folded ? "▸" : "▾")
            .on_click((_e, cx) => {
              this.folded[s.id] = !folded;
              cx.stop_propagation();
              cx.notify();
            })))
        .child(div().flex_1().truncate().text_color(s.active ? t.foreground : t.muted).font_semibold().child(s.name))
        .when(multi, (el) => el.child(div().text_color(t.dim).text_size(11).child(`${repos.length} 個 repo`)));

      const fallback = repos === undefined ? s.branch : null; // 第一次掃描完成前先用 Herdr 給的分支
      const spaceRow = v_flex()
        .id(`gb-${s.id}`)
        .px(10).py(6).gap(2).rounded(6)
        .when(s.active, (el) => el.bg(t.selected))
        .hover((st) => st.bg(t.hover))
        .on_click(() => run("space.select", { id: s.id }))
        .child(head)
        .when(single && single.name !== s.name, (el) => el.child(
          div().truncate().text_size(12).text_color(t.muted).child(single.name)))
        .when(!multi, (el) => el.child(
          this.branchLine(t, single?.status?.branch ?? fallback, single?.status, "（沒有 git repo）", single)));

      const childRows = multi && !folded
        ? repos.map((c) => v_flex()
            .id(`gb-${s.id}-${c.path}`)
            .pl(28).pr(10).py(4).gap(1).rounded(6)
            .hover((st) => st.bg(t.hover))
            .on_click(() => {
              // 切到這個 space，並在「變更」分頁打開這個 repo
              run("space.select", { id: s.id });
              setShared("git-scm.repo", { path: c.path, machine: c.machine });
              run("layout.select", { stack: "right-tools-stack", child: "git-scm" });
              run("git-scm.show");
            })
            .child(div().truncate().text_size(12).text_color(t.muted).child(c.name))
            .child(this.branchLine(t, c.status?.branch, c.status, "（讀不到狀態）", c)))
        : [];

      return v_flex().gap(1).child(spaceRow).children(childRows);
    });

    return v_flex().size_full().bg(t.chrome).text_size(13)
      .when(!props()?.tabbed, (el) => el.child(h_flex().h(46).px(12).items_center().text_color(t.dim).text_size(11).child("GIT 分支")))
      .when(!!props()?.tabbed, (el) => el.pt(6))
      .child(v_flex().flex_1().px(4).gap(4).overflow_y_scrollbar().children(rows));
  }
}
