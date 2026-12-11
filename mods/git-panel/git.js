// git-panel 用的 git 指令與解析。所有讀取都加 --no-optional-locks，不搶 .git/index.lock
import { exec, spaces, panes, home } from "herdr";

export const join = (a, b) => (a.endsWith("/") ? a + b : `${a}/${b}`);
export const base = (p) => p.replace(/\/+$/, "").split("/").pop();

export async function git(repo, args, timeout = 30000) {
  try {
    const r = await exec("git", args, { cwd: repo.path, on: repo.machine, timeout });
    return { ok: r.code === 0, code: r.code, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { ok: false, code: -1, out: "", err: String(e) };
  }
}

// ---- 找 repo ----
// 每個 space 看它所有終端機目前所在的目錄：在 repo 裡就列那個 repo，並且一律往下一層找子 repo。
async function topLevel(cwd, on) {
  try {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 5000 });
    return r.code === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}
async function childRepos(cwd, on) {
  try {
    const r = await exec("sh", ["-c", 'for d in */; do [ -e "$d.git" ] && printf "%s\\n" "${d%/}"; done'], { cwd, on, timeout: 5000 });
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}
async function hasCommits(path, on) {
  try {
    const r = await exec("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: path, on, timeout: 5000 });
    return r.code === 0;
  } catch { return false; }
}
function rootsOf(space) {
  const tabIds = new Set(space.tabs.map((t) => t.id));
  const roots = new Set(panes().filter((p) => tabIds.has(p.tab) && p.cwd).map((p) => p.cwd));
  if (roots.size === 0 && space.folder && space.folder !== home()) roots.add(space.folder);
  return [...roots];
}

// 所有 space 的 repo：[{ path, name, machine, spaceId, spaceName, active }]
export async function findRepos() {
  const out = [];
  await Promise.all(spaces().map(async (s) => {
    const found = await Promise.all(rootsOf(s).map(async (root) => ({
      top: await topLevel(root, s.machine),
      kids: (await childRepos(root, s.machine)).map((n) => join(root, n)),
    })));
    const kids = new Set(found.flatMap((f) => f.kids));
    const tops = new Set(found.map((f) => f.top).filter(Boolean));
    let paths = [...new Set([...tops, ...kids])].sort();
    if (kids.size > 0) {
      // 外層 repo 沒有 commit、底下又有子 repo：只是裝專案的資料夾，不列
      const keep = await Promise.all(paths.map(async (p) => kids.has(p) || !tops.has(p) || hasCommits(p, s.machine)));
      paths = paths.filter((_p, i) => keep[i]);
    }
    for (const path of paths) {
      out.push({ path, name: base(path), machine: s.machine, spaceId: s.id, spaceName: s.name, active: s.active });
    }
  }));
  const seen = new Set();
  return out.filter((r) => {
    const k = `${r.machine ?? ""}:${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---- 狀態 ----
// git status --porcelain=v2 --branch -z --untracked-files=all
export function parseStatus(raw) {
  const st = {
    branch: null, oid: null, upstream: null, ahead: 0, behind: 0, hasHead: true,
    staged: [], unstaged: [], untracked: [], conflicts: [],
  };
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    if (e.startsWith("# ")) {
      const [, key, ...rest] = e.split(" ");
      const v = rest.join(" ");
      if (key === "branch.oid") { st.oid = v; st.hasHead = v !== "(initial)"; }
      else if (key === "branch.head") st.branch = v === "(detached)" ? null : v;
      else if (key === "branch.upstream") st.upstream = v;
      else if (key === "branch.ab") {
        const m = v.match(/\+(\d+) -(\d+)/);
        if (m) { st.ahead = Number(m[1]); st.behind = Number(m[2]); }
      }
      continue;
    }
    const type = e[0];
    if (type === "?") { st.untracked.push({ path: e.slice(2), code: "?" }); continue; }
    if (type === "!") continue;
    const f = e.split(" ");
    if (type === "1") {
      const xy = f[1];
      const path = f.slice(8).join(" ");
      if (xy[0] !== ".") st.staged.push({ path, code: xy[0] });
      if (xy[1] !== ".") st.unstaged.push({ path, code: xy[1] });
    } else if (type === "2") {
      const xy = f[1];
      const path = f.slice(9).join(" ");
      const orig = parts[++i];
      if (xy[0] !== ".") st.staged.push({ path, orig, code: xy[0] });
      if (xy[1] !== ".") st.unstaged.push({ path, code: xy[1] });
    } else if (type === "u") {
      st.conflicts.push({ path: f.slice(10).join(" "), code: "U" });
    }
  }
  return st;
}

export async function loadStatus(repo) {
  const r = await git(repo, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], 15000);
  if (!r.ok) return { error: (r.err || r.out).trim() || `git 結束碼 ${r.code}` };
  const st = parseStatus(r.out);
  // 合併、rebase、cherry-pick 進行中
  const s = await git(repo, ["rev-parse", "--git-path", "MERGE_HEAD", "--git-path", "rebase-merge", "--git-path", "rebase-apply", "--git-path", "CHERRY_PICK_HEAD"], 5000);
  st.operation = null;
  if (s.ok) {
    const [merge, rm, ra, cp] = s.out.split("\n");
    const t = await exec("sh", ["-c", 'for p in "$@"; do [ -e "$p" ] && echo 1 || echo 0; done', "sh", merge, rm, ra, cp], { cwd: repo.path, on: repo.machine, timeout: 5000 }).catch(() => null);
    const flags = t ? t.stdout.split("\n") : [];
    if (flags[0] === "1") st.operation = "合併";
    else if (flags[1] === "1" || flags[2] === "1") st.operation = "rebase";
    else if (flags[3] === "1") st.operation = "cherry-pick";
  }
  return st;
}

// ---- 防護 ----
// 規範禁止 commit 的檔案：.env、*.p8、*.der、*-key.json、*.pem（.env.example 這類範本除外）
export function isSensitive(path) {
  const name = base(path);
  if (/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name)) return true;
  return /\.(p8|der|pem)$/i.test(name) || /-key\.json$/i.test(name);
}

export const CODE = { M: "修改", A: "新增", D: "刪除", R: "改名", C: "複製", T: "類型", U: "衝突", "?": "未追蹤" };

export function ago(ms) {
  if (ms == null) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "剛剛";
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

// 檔案最後修改時間（ms），不存在就是 null
export async function mtimes(repo, paths) {
  if (paths.length === 0) return [];
  try {
    const r = await exec("perl", ["-e", 'for (@ARGV) { my @s = lstat $_; print @s ? $s[9] : "", "\\n" }', "--", ...paths], {
      cwd: repo.path, on: repo.machine, timeout: 10000,
    });
    const lines = r.stdout.split("\n");
    return paths.map((_p, i) => (lines[i] ? Number(lines[i]) * 1000 : null));
  } catch { return paths.map(() => null); }
}

// ---- 清單用的輕量狀態：分支、領先／落後、改過的已追蹤檔案數（不掃未追蹤的檔案，比較快）----
export async function quickStatus(repo) {
  const r = await git(repo, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=no"], 8000);
  if (!r.ok) return null;
  const info = { branch: null, upstream: null, ahead: 0, behind: 0, dirty: 0, detached: false };
  for (const line of r.out.split("\n")) {
    if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      info.detached = head === "(detached)";
      info.branch = info.detached ? null : head;
    } else if (line.startsWith("# branch.upstream ")) info.upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+) -(\d+)/);
      if (m) { info.ahead = Number(m[1]); info.behind = Number(m[2]); }
    } else if (/^[12u] /.test(line)) info.dirty += 1;
  }
  return info;
}
