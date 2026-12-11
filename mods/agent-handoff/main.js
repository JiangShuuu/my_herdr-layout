// 交接給其他 agent：請來源 agent 把 review 寫成檔案，再把檔案交給目標 agent。
// 交接檔放在 ~/.herdr-handoff/（repo 外面，不會被 commit）。
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { exec, panes, spaces, focused, theme, run, notify, props, closeOverlay, readTextFile, pickFiles, home, checking, settings } from "herdr";

const NEW_CLAUDE = "__new_claude__";
const DEFAULT_NOTE = "請依照這份 review 修改。先列出你打算改的項目和順序，有疑問先問我，不要自行 commit。";
const SAVE_KEY = "handoff-state";
const SAVE_HOURS = 6; // 多久以內重開會接著上次的進度
const expand = (p) => (p.startsWith("~/") ? home() + p.slice(1) : p);
// 視窗模式下，沒擋住的按壓會拖動視窗：控制項都要擋
const stop = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());
const STATUS = { working: "工作中", idle: "閒置", done: "完成", blocked: "等你回應", error: "錯誤" };

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop() || "home";
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
const short = (p) => (p && p.startsWith(home()) ? "~" + p.slice(home().length) : p ?? "");

// 所有 agent 終端機：{ terminal, pane, name, key, cwd, status, machine, where, focused }
function agents() {
  const tabInfo = {};
  for (const s of spaces()) for (const t of s.tabs) tabInfo[t.id] = { space: s, tab: t };
  return panes()
    .filter((p) => p.terminal && p.program?.agent)
    .map((p) => {
      const info = tabInfo[p.tab];
      return {
        terminal: p.terminal, pane: p.pane, name: p.program.name, key: p.program.key,
        cwd: p.cwd, status: p.status, machine: info?.space.machine ?? null, focused: p.focused,
        where: info ? `${info.space.name}／${info.tab.name}` : "",
      };
    });
}

export default class AgentHandoff extends View {
  init(_props, cx) {
    const list = agents();
    const f = focused();
    const src = list.find((a) => a.terminal === f?.terminal) ?? list.find((a) => a.focused) ?? list[0] ?? null;
    this.source = src?.terminal ?? null;
    this.target = list.find((a) => a.terminal !== this.source)?.terminal ?? NEW_CLAUDE;
    this.openList = null;      // "source" | "target"
    this.repoName = null;
    this.file = null;          // 交接檔路徑
    this.fileInfo = null;      // { size, preview }
    this.asked = false;        // 已經請來源寫檔
    this.busy = null;
    this.error = null;
    this.note = TextareaState.new({ value: DEFAULT_NOTE, rows: 3 });
    this.note.set_auto_grow(2, 6);
    this.note.on("change", () => this.save());
    this.pathInput = InputState.new({ placeholder: "或直接輸入／貼上交接檔路徑（可用 ~/）" });
    this.pathInput.on("change", (_e, cx) => {
      const v = expand(this.pathInput.value().trim());
      if (v === this.file) return;
      this.file = v || null;
      this.fileInfo = null;
      this.save();
      if (this.file) this.checkFile(cx);
      cx.notify();
    });
    this.handle = cx.focus_handle();
    if (checking()) return;
    // 上次沒做完的交接：接著做
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(SAVE_KEY) ?? "null"); } catch {}
    if (saved && Date.now() - saved.at < SAVE_HOURS * 3600000 && list.some((a) => a.terminal === saved.source)) {
      this.source = saved.source;
      this.target = saved.target === NEW_CLAUDE || list.some((a) => a.terminal === saved.target) ? saved.target : this.target;
      this.file = saved.file;
      this.asked = !!saved.asked;
      this.repoName = saved.repoName;
      if (saved.note) this.note.set_value(saved.note);
      this.pathInput.set_value(this.file ?? "");
      this.checkFile(cx);
    } else {
      this.resetFile(cx);
    }
    // 已經請來源寫檔：每 2 秒看檔案出現了沒
    cx.timer.every(2000, (cx) => { if (this.file) this.checkFile(cx); });
  }

  save() {
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify({
        at: Date.now(), source: this.source, target: this.target, file: this.file,
        asked: this.asked, repoName: this.repoName, note: this.note.value(),
      }));
    } catch {}
  }

  close() {
    closeOverlay(props().overlay);
  }

  src() { return agents().find((a) => a.terminal === this.source) ?? null; }
  tgt() { return agents().find((a) => a.terminal === this.target) ?? null; }

  // 依來源產生新的交接檔路徑：~/.herdr-handoff/<repo>-<時間>-<程式>.md
  resetFile(cx) {
    const s = this.src();
    this.asked = false;
    this.fileInfo = null;
    this.error = null;
    if (!s) { this.file = null; return; }
    cx.spawn(async (cx) => {
      let repo = base(s.cwd);
      try {
        const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: s.cwd ?? home(), on: s.machine, timeout: 5000 });
        if (r.code === 0) repo = base(r.stdout.trim());
      } catch {}
      this.repoName = repo;
      this.file = `${home()}/.herdr-handoff/${slug(repo)}-${stamp()}-${slug(s.key || s.name)}.md`;
      this.pathInput.set_value(this.file);
      this.save();
      cx.notify();
    });
  }

  checkFile(cx) {
    const file = this.file;
    const s = this.src();
    cx.spawn(async (cx) => {
      let text = null;
      try { text = await readTextFile(file, { on: s?.machine ?? null }); } catch {}
      if (file !== this.file) return;
      const info = text == null ? null : { size: text.length, preview: text.split("\n").slice(0, 20).join("\n") };
      if (JSON.stringify(info) !== JSON.stringify(this.fileInfo)) { this.fileInfo = info; cx.notify(); }
    });
  }

  async send(terminal, text) {
    const r = await exec("hc", ["send", terminal, text], { timeout: 15000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc 結束碼 ${r.code}`);
  }

  askSource(cx) {
    const s = this.src();
    if (!s || !this.file || this.busy) return;
    const msg = [
      `請把你這次的 review 結論完整寫成一份 Markdown 檔，存到：${this.file}`,
      "（資料夾不存在就先建立。）內容要包含：review 的範圍（repo、分支或 PR）、每個問題的檔案與行號、嚴重程度、建議的改法。",
      "只寫這個檔案，不要修改任何程式碼。寫完回覆「交接檔已完成」。",
    ].join("\n");
    this.busy = `正在請 ${s.name} 寫交接檔…`;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", `${home()}/.herdr-handoff`], { on: s.machine, timeout: 5000 });
        await this.send(s.terminal, msg);
        this.asked = true;
        this.save();
      } catch (e) {
        this.error = `送不出去：${e.message ?? e}`;
      }
      this.busy = null;
      cx.notify();
    });
  }

  pickExisting(cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "選擇 review 檔案", multiple: false }).catch(() => null);
      if (files?.[0]) {
        this.file = files[0];
        this.pathInput.set_value(this.file);
        this.asked = true;
        this.save();
        this.fileInfo = null;
        this.checkFile(cx);
        cx.notify();
      }
    });
  }

  handoff(cx) {
    const s = this.src();
    if (!this.file || !this.fileInfo || this.busy) return;
    const extra = this.note.value().trim();
    const msg = `${s?.name ?? "另一個 agent"} 對 ${this.repoName ?? "這個專案"} 做了 review，結果在：${this.file}\n請先讀這個檔案。${extra}`;
    this.busy = "交接中…";
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (this.target === NEW_CLAUDE) {
          run("tab.new", { folder: s?.cwd ?? undefined, argv: ["claude"], task: msg, name: "接手" });
          notify({ title: "已新開 Claude Code 接手", body: short(this.file), level: "success" });
        } else {
          const t = this.tgt();
          await this.send(this.target, msg);
          if (t) run("pane.focus", { terminal: t.terminal });
          notify({ title: `已交給 ${t?.name ?? this.target}`, body: short(this.file), level: "success" });
        }
        localStorage.removeItem(SAVE_KEY); // 交接完成，下次重新開始
        this.close();
      } catch (e) {
        this.error = `交接失敗：${e.message ?? e}`;
        this.busy = null;
        cx.notify();
      }
    });
  }

  // ---------- 畫面 ----------
  button(t, id, label, primary, enabled, onClick) {
    return stop(h_flex().id(id)).h(30).px(12).items_center().justify_center().rounded(6).text_size(12)
      .border_1().border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .when(!enabled, (el) => el.opacity(0.45))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
      .child(label);
  }

  agentLine(t, a) {
    return h_flex().gap(8).items_center().min_w(0)
      .child(div().flex_shrink_0().font_semibold().text_color(t.foreground).child(a.name))
      .child(div().flex_shrink_0().text_size(11).text_color(a.status === "working" ? t.accent : t.dim).child(STATUS[a.status] ?? a.status ?? ""))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${a.terminal}・${a.where}・${short(a.cwd)}`));
  }

  picker(t, which, current, options) {
    const open = this.openList === which;
    const label = current === NEW_CLAUDE
      ? div().text_color(t.foreground).child("新開 Claude Code（和來源同一個資料夾）")
      : (() => { const a = agents().find((x) => x.terminal === current); return a ? this.agentLine(t, a) : div().text_color(t.dim).child("請選擇"); })();
    return v_flex().gap(4)
      .child(stop(h_flex().id(`pick-${which}`)).px(10).py(7).gap(8).items_center().rounded(6).border_1()
        .border_color(open ? t.accent : t.input).bg(t.surface).cursor_pointer()
        .on_click((_e, cx) => { this.openList = open ? null : which; cx.notify(); })
        .child(div().flex_1().min_w(0).child(label))
        .child(div().text_size(10).text_color(t.dim).child(open ? "▴" : "▾")))
      .when(open, (el) => el.child(v_flex().p(4).gap(1).rounded(6).border_1().border_color(t.border).bg(t.popover)
        .children(options.map((o) => stop(h_flex().id(`opt-${which}-${o}`)).px(8).py(5).rounded(4).cursor_pointer()
          .when(o === current, (r) => r.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.openList = null;
            if (which === "source") {
              this.source = o;
              if (this.target === o) this.target = agents().find((a) => a.terminal !== o)?.terminal ?? NEW_CLAUDE;
              this.resetFile(cx);
            } else this.target = o;
            this.save();
            cx.notify();
          })
          .child(div().flex_1().min_w(0).child(o === NEW_CLAUDE
            ? div().text_color(t.foreground).child("新開 Claude Code（和來源同一個資料夾）")
            : this.agentLine(t, agents().find((a) => a.terminal === o))))))));
  }

  step(t, n, title, body) {
    return v_flex().gap(6)
      .child(h_flex().gap(8).items_center()
        .child(div().w(20).h(20).rounded(10).bg(t.raised).text_size(11).text_color(t.muted)
          .flex().items_center().justify_center().child(String(n)))
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title)))
      .child(div().pl(28).child(body));
  }

  render(cx) {
    const t = theme();
    const list = agents();
    const s = this.src();
    const tg = this.target === NEW_CLAUDE ? null : this.tgt();
    const mono = settings().font_family;

    if (list.length === 0) {
      return v_flex().size_full().p(18).gap(10).bg(t.popover)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("交接給其他 agent"))
        .child(div().text_color(t.dim).child("目前沒有任何 agent 終端機。"));
    }

    const fileBody = v_flex().gap(6)
      .child(stop(div().id("path-box")).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input)
        .bg(t.surface).text_size(12).cursor_text().child(Input.new(this.pathInput).h_full().w_full().text_color(t.foreground)))
      .child(h_flex().gap(8).items_center()
        .child(this.button(t, "ask", this.asked ? `再請 ${s?.name ?? "來源"} 寫一次` : `請 ${s?.name ?? "來源"} 寫交接檔`, !this.asked, !!s && !!this.file && !this.busy, (cx) => this.askSource(cx)))
        .child(this.button(t, "existing", "改用現有檔案", false, !this.busy, (cx) => this.pickExisting(cx)))
        .child(div().flex_1().text_size(11).text_color(this.fileInfo ? (t.ansi2 ?? t.accent) : t.dim)
          .child(this.fileInfo ? `已產生（${this.fileInfo.size} 字）` : this.asked ? "等待檔案出現…" : "")))
      .when(!!this.fileInfo, (el) => el.child(div().max_h(150).overflow_y_scrollbar().p(8).rounded(4).bg(t.background)
        .border_1().border_color(t.border).text_size(11).text_color(t.muted)
        .when(typeof mono === "string" && mono.length > 0, (e) => e.font_family(mono))
        .child(this.fileInfo.preview)));

    const targetOptions = [...list.filter((a) => a.terminal !== this.source).map((a) => a.terminal), NEW_CLAUDE];
    const targetBody = v_flex().gap(6)
      .child(this.picker(t, "target", this.target, targetOptions))
      .when(tg?.status === "working", (el) => el.child(div().text_size(11).text_color(t.ansi3 ?? t.dim)
        .child("目標正在工作，訊息會排在它這一輪之後。")))
      .child(div().text_size(11).text_color(t.dim).child("附加指示："))
      .child(stop(div().id("note-box")).rounded(6).border_1().border_color(t.input).bg(t.surface).p(4).text_size(12).child(Textarea.new(this.note)));

    return v_flex().id("agent-handoff").size_full().min_h(0).p(18).gap(14).bg(t.popover).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.close(); } })
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("交接給其他 agent"))
        .child(this.button(t, "restart", "重新開始", false, !this.busy, (cx) => {
          localStorage.removeItem(SAVE_KEY);
          this.note.set_value(DEFAULT_NOTE);
          this.resetFile(cx);
          cx.notify();
        }))
        .child(div().text_size(11).text_color(t.dim).child("可拖曳・Esc 關閉")))
      .child(v_flex().flex_1().min_h(0).gap(14).overflow_y_scrollbar()
        .child(this.step(t, 1, "來源 agent（做完 review 的那個）", this.picker(t, "source", this.source, list.map((a) => a.terminal))))
        .child(this.step(t, 2, "交接檔", fileBody))
        .child(this.step(t, 3, "交給誰", targetBody)))
      .when(!!this.busy, (el) => el.child(div().text_size(12).text_color(t.accent).child(this.busy)))
      .when(!!this.error, (el) => el.child(div().text_size(12).text_color(t.ansi1 ?? t.foreground).child(this.error)))
      .child(h_flex().justify_end().gap(8)
        .child(this.button(t, "cancel", "關閉（保留進度）", false, true, () => this.close()))
        .child(this.button(t, "go",
          this.target === NEW_CLAUDE ? "新開 Claude 並交接" : `交給 ${tg?.name ?? "目標"}`,
          true, !!this.fileInfo && !this.busy, (cx) => this.handoff(cx))));
  }
}
