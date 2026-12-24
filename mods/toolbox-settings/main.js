// Toolbox settings: add, rename and remove tools, and point each at its script ("指定位置")
// and program ("指定程式"). Every change saves straight to toolbox.json.
// A tool only shows in the Toolbox popup while its script path exists.
// Enter saves a rename; Esc cancels a rename, otherwise closes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, pickFiles, readTextFile, writeTextFile, props, closeOverlay, theme, appHome } from "herdr";

const TOOLS_FILE = `${appHome().replace(/[\\/]+$/, "")}/toolbox.json`;

// Used until toolbox.json exists (the first change creates it).
const DEFAULT_TOOLS = [
  {
    id: "attendance",
    name: "出勤補登",
    path: "C:\\SPB_Data\\REA_CLI_everything\\tools\\fill_attendance.py",
    program: "C:\\Users\\honjayt\\AppData\\Local\\Python\\pythoncore-3.15-64\\python.exe",
    args: ["-u", "{path}"],
    cwd: "C:\\SPB_Data\\REA_CLI_everything",
  },
];

// null = the file exists but isn't a valid toolbox file.
function parseTools(text) {
  if (text == null) return JSON.parse(JSON.stringify(DEFAULT_TOOLS));
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ""));
    return Array.isArray(data.tools) ? data.tools : null;
  } catch {
    return null;
  }
}

// Whether a path exists on disk (a literal path, so brackets and such are safe).
async function exists(path) {
  if (!path) return false;
  const q = path.replace(/'/g, "''");
  const r = await exec(
    "powershell",
    ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Test-Path -LiteralPath '${q}'`],
    { timeout: 15000 },
  ).catch(() => null);
  return r?.stdout.trim() === "True";
}

export default class ToolboxSettings extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.tools = [];
    this.found = [];
    this.raw = null; // file text as last read or written; the write's expected snapshot
    this.error = "";
    this.editing = null; // index of the tool whose name is being edited
    this.nameInput = InputState.new({ value: "" });
    this.nameInput.on("submit", (_e, cx) => this.finishRename(cx));

    cx.spawn(async (cx) => {
      const text = await readTextFile(TOOLS_FILE);
      this.raw = text;
      const parsed = parseTools(text);
      if (parsed === null) this.error = "toolbox.json 格式錯誤，請先修正檔案後再開啟設定";
      else this.tools = parsed;
      this.found = await Promise.all(this.tools.map((t) => exists(t.path)));
      cx.notify();
    });
  }

  async persist(cx) {
    if (this.error) return;
    const text = JSON.stringify({ tools: this.tools }, null, 2) + "\n";
    try {
      await writeTextFile(TOOLS_FILE, text, this.raw);
      this.raw = text;
    } catch {
      this.error = "toolbox.json 已被其他地方修改，請關閉後重新開啟設定";
    }
    this.found = await Promise.all(this.tools.map((t) => exists(t.path)));
    cx.notify();
  }

  // Apply a change to the list, then save it.
  mutate(cx, change) {
    change();
    cx.notify();
    cx.spawn(async (cx) => this.persist(cx));
  }

  pick(i, field, cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: field === "path" ? "選擇工具腳本" : "選擇執行程式" });
      if (!files?.[0]) return;
      this.tools[i][field] = files[0];
      await this.persist(cx);
    });
  }

  rename(i, cx) {
    this.nameInput.set_value(this.tools[i].name);
    this.editing = i;
    this.nameInput.focus();
    cx.notify();
  }

  finishRename(cx) {
    const i = this.editing;
    if (i === null) return;
    const name = this.nameInput.value().trim();
    this.editing = null;
    if (name) this.mutate(cx, () => (this.tools[i].name = name));
    else cx.notify();
  }

  render() {
    const t = theme();
    const button = (id, text, action, primary = false) =>
      h_flex()
        .id(id)
        .h(30)
        .px(12)
        .items_center()
        .rounded(8)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12)
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click(action)
        .child(text);

    const row = (tool, i) => {
      const ok = this.found[i];
      const status = !tool.path ? "未設定位置" : ok ? "✓ 找到" : "✗ 找不到（不顯示）";
      return v_flex()
        .id(`tbs-${i}`)
        .gap(6)
        .p(10)
        .rounded(8)
        .border_1()
        .border_color(t.input)
        .bg(t.background)
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(
              this.editing === i
                ? Input.new(this.nameInput).h(28).w(200).px(8).rounded(6).border_1().border_color(t.accent).bg(t.raised).text_color(t.foreground)
                : div().font_semibold().child(tool.name),
            )
            .child(div().text_size(11).text_color(ok ? t.muted : t.blocked).child(status))
            .child(div().flex_1())
            .child(button(`tbs-rename-${i}`, "改名", (_e, cx) => this.rename(i, cx)))
            .child(button(`tbs-path-${i}`, "指定位置", (_e, cx) => this.pick(i, "path", cx)))
            .child(button(`tbs-prog-${i}`, "指定程式", (_e, cx) => this.pick(i, "program", cx)))
            .child(
              button(`tbs-del-${i}`, "刪除", (_e, cx) =>
                this.mutate(cx, () => {
                  this.tools.splice(i, 1);
                  this.editing = null;
                }),
              ),
            ),
        )
        .child(div().text_size(11).text_color(t.dim).truncate().child(tool.path || "尚未指定腳本位置"));
    };

    return v_flex()
      .id("toolbox-settings")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        if (this.editing !== null) {
          this.editing = null;
          cx.notify();
        } else {
          closeOverlay(props()?.overlay);
        }
      })
      .w_full()
      .h_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.8)
      .child(
        h_flex()
          .items_center()
          .child(div().flex_1().text_size(15).font_semibold().child("Toolbox 設定"))
          .child(div().text_size(11).text_color(t.dim).child("Esc")),
      )
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(v_flex().gap(8).children(this.tools.map(row)))
      .when(this.tools.length === 0 && !this.error, (el) =>
        el.child(div().text_color(t.dim).child("還沒有工具，按「新增工具」開始")),
      )
      .child(
        h_flex()
          .pt(4)
          .gap(8)
          .justify_between()
          .child(
            button("tbs-add", "新增工具", (_e, cx) =>
              this.mutate(cx, () =>
                this.tools.push({ id: `tool-${Date.now()}`, name: "新工具", path: "", program: "", args: ["{path}"], cwd: "" }),
              ),
            ),
          )
          .child(button("tbs-close", "關閉", () => closeOverlay(props()?.overlay), true)),
      );
  }
}
