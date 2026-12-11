// Each space's tabs, listed under it in the sidebar. A tab closed in the tab bar is only
// put away (tab.settle, see my-tabs): it keeps running and shows here, dimmed. A tab that
// ends anyway (exit, its program quit, closed elsewhere) leaves a record here; clicking it
// opens a new tab in the same folder. Only the trash button really removes a tab or a record.

import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, machines, run, knownAgents, checking } from "herdr";

const KEY = "tab-memory";
const FOLD_KEY = "spaces.tabs-folded";

// Same as the tab bar: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// The tab bar's naming rule: a name the person gave stays, else the agent's live title or the program.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

function load(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v && typeof v === "object" ? v : fallback;
  } catch { return fallback; }
}

export class TabMemory {
  constructor(cx, persist) {
    this.persist = persist;
    // tab id -> { space, name, named, folder, program, machine, ghost, endedAt }
    this.records = load(KEY, {});
    this.folded = new Set(Array.isArray(load(FOLD_KEY, null)) ? load(FOLD_KEY, []) : []);
    this.removed = new Set(); // tabs closed with the trash button: no record when they go
    this.hover = null;
    this.runs = {}; // program key -> how to start that agent again
    this.saved = JSON.stringify(this.records);
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        for (const a of await knownAgents()) if (a.run?.length) this.runs[a.key] = a.run;
      } catch {}
      cx.notify();
    });
  }

  save() {
    const now = JSON.stringify(this.records);
    if (now === this.saved) return;
    this.saved = now;
    if (this.persist) localStorage.setItem(KEY, now);
  }

  toggleFold(id) {
    this.folded.has(id) ? this.folded.delete(id) : this.folded.add(id);
    if (this.persist) localStorage.setItem(FOLD_KEY, JSON.stringify([...this.folded]));
  }

  // Compare what runs now with what was remembered: remember live tabs, turn vanished ones
  // into records, drop records of closed spaces. Only for machines whose layout is loaded,
  // so a machine still loading (or away) doesn't turn its tabs into records.
  sync(sp, ps) {
    const ms = machines();
    const ready = (m) => {
      const slot = ms.find((k) => (k.name ?? null) === (m ?? null));
      return slot ? slot.layout === "ready" : m == null;
    };
    const live = new Set();
    for (const s of sp) {
      for (const tab of s.tabs ?? []) {
        live.add(tab.id);
        const mine = ps.filter((p) => p.tab === tab.id);
        const lead = mine.find((p) => p.program?.agent) ?? mine[0];
        const prev = this.records[tab.id];
        const program = lead?.program
          ? { key: lead.program.key, name: lead.program.name, icon: lead.program.icon, tint: lead.program.tint, agent: lead.program.agent }
          : prev?.program ?? null;
        this.records[tab.id] = {
          space: s.id, machine: s.machine ?? null,
          name: label(tab, lead), named: tab.named, tabName: tab.name,
          folder: mine.find((p) => p.cwd)?.cwd ?? prev?.folder ?? (s.folder || null),
          program, ghost: false, endedAt: null,
        };
      }
    }
    const spaceIds = new Set(sp.map((s) => s.id));
    for (const [id, r] of Object.entries(this.records)) {
      if (live.has(id) || !ready(r.machine)) continue;
      if (!spaceIds.has(r.space) || this.removed.has(id)) {
        delete this.records[id];
        this.removed.delete(id);
      } else if (!r.ghost) {
        r.ghost = true;
        r.endedAt = Date.now();
      }
    }
    this.save();
  }

  open(space, tab) {
    run("space.select", { id: space.id });
    run("tab.select", { id: tab.id });
  }

  reopen(id, r) {
    const args = { space: r.space };
    if (r.folder) args.folder = r.folder;
    if (r.named && r.tabName) args.name = r.tabName;
    const again = r.program?.agent ? this.runs[r.program.key] : null;
    if (again) args.argv = again;
    run("space.select", { id: r.space });
    run("tab.new", args);
    delete this.records[id];
    this.save();
  }

  trash(id, r) {
    if (r.ghost) delete this.records[id];
    else { this.removed.add(id); run("tab.close", { id }); }
    this.save();
  }

  // The rows under one space: its tabs in order, then records of ended ones.
  rows(space, t) {
    if (this.folded.has(space.id)) return [];
    const tabs = space.tabs ?? [];
    const running = tabs.length;
    const visible = tabs.filter((c) => !c.settled).length;
    const ghosts = Object.entries(this.records)
      .filter(([id, r]) => r.ghost && r.space === space.id && !tabs.some((c) => c.id === id))
      .sort((a, b) => (a[1].endedAt ?? 0) - (b[1].endedAt ?? 0));
    const items = tabs.map((tab) => this.row(space, tab.id, this.records[tab.id], tab, running, visible, t));
    for (const [id, r] of ghosts) items.push(this.row(space, id, r, null, running, visible, t));
    return items;
  }

  row(space, id, r, tab, running, visible, t) {
    const ghost = !tab;
    const settled = tab?.settled;
    const shown = tab && space.active && tab.active && !settled;
    const hovered = this.hover === id;
    const program = r?.program;
    const ink = shown ? t.foreground : ghost || settled ? t.dim : t.muted;
    const stop = (_e, cx) => cx.stop_propagation();
    const action = (key, glyph, tip, fn) => h_flex().id(`tabrow-${key}-${id}`).size(20).flex_none().items_center().justify_center().rounded(5)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); fn(); cx.notify(); }).child(glyph);
    // Closing a space's last running tab would close the space too: that's the space menu's job.
    const canTrash = ghost || running > 1;
    return h_flex().id(`tabrow-${id}`).h(26).flex_none().pl(32).pr(4).gap(7).items_center().rounded(7).text_size(12.5)
      .when(Boolean(shown), (el) => el.bg(t.selected))
      .when(!shown, (el) => el.hover((s) => s.bg(t.hover)))
      .cursor_pointer()
      .on_hover((h, cx) => {
        const next = h ? id : this.hover === id ? null : this.hover;
        if (next !== this.hover) { this.hover = next; cx.notify(); }
      })
      .on_click((_e, cx) => { ghost ? this.reopen(id, r) : this.open(space, tab); cx.notify(); })
      .when(ghost, (el) => el.tooltip(`已結束：點一下在 ${r?.folder ?? "原資料夾"} 重開`))
      .child(div().size(14).flex_none().opacity(ghost || settled ? 0.5 : 1)
        .when(Boolean(program?.icon), (el) => el.child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
      .child(div().flex_1().min_w(0).truncate().text_color(ink).when(ghost, (el) => el.opacity(0.75)).child(r?.name ?? tab?.name ?? "Terminal"))
      .when(!ghost && tab.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(!ghost && (tab.status === "blocked" || tab.status === "done"), (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])))
      .when(ghost && !hovered, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("已結束")))
      .when(Boolean(settled) && !hovered, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("收起")))
      .when(hovered && !ghost && !settled && visible > 1, (el) => el.child(action("settle", svg("mods/workspace-chrome/archive.svg").size(12), "收起（程式繼續跑）",
        () => run("tab.settle", { id }))))
      .when(hovered && canTrash, (el) => el.child(action("trash", svg("mods/my-side/trash.svg").size(12),
        ghost ? "刪除這筆記錄" : "關閉並移除（結束程式）", () => this.trash(id, r))))
      .when(hovered && !canTrash, (el) => el.child(div().id(`tabrow-last-${id}`).flex_none().text_size(11).text_color(t.dim)
        .tooltip("這是最後一個 tab：要移除請用 space 的右鍵選單關閉 space").child("最後一個")));
  }
}
