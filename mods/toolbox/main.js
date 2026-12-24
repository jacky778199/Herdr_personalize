// Toolbox popup: lists the tools in toolbox.json whose script path exists, plus 設定…
// ↑/↓ move, Enter runs, Esc closes.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, notify, readTextFile, props, closeOverlay, openOverlay, theme, appHome } from "herdr";

const TOOLS_FILE = `${appHome().replace(/[\\/]+$/, "")}/toolbox.json`;

// Used until toolbox.json exists (the settings dialog creates it on the first change).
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

function runTool(t) {
  const args = (t.args ?? ["{path}"]).map((a) => a.replace(/\{path\}/g, t.path));
  const cwd = t.cwd || t.path.replace(/[\\/][^\\/]*$/, "");
  notify({ title: t.name, body: "開始執行", level: "info", timeout: 3000 });
  exec(t.program || t.path, args, { cwd, timeout: 60 * 60 * 1000 })
    .then((r) => {
      const last = (r.stdout ?? "").trim().split(/\r?\n/).pop() ?? "";
      notify(
        r.code === 0
          ? { title: t.name, body: last || "完成", level: "success" }
          : { title: t.name, body: `失敗 (exit ${r.code})`, level: "error" },
      );
    })
    .catch((e) => notify({ title: t.name, body: String(e), level: "error" }));
}

function openSettings() {
  openOverlay({ mod: "toolbox-settings", kind: "dialog", width: 640, height: 0.75 });
}

export default class Toolbox extends View {
  init(_props, cx) {
    this.at = 0;
    this.tools = [];
    this.found = [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      this.tools = parseTools(await readTextFile(TOOLS_FILE)) ?? [];
      this.found = await Promise.all(this.tools.map((t) => exists(t.path)));
      cx.notify();
    });
  }

  items() {
    const tools = this.tools
      .filter((_t, i) => this.found[i])
      .map((t) => ({ label: t.name, icon: "terminal", run: () => runTool(t) }));
    return [...tools, { label: "設定…", icon: "settings", run: openSettings, last: true }];
  }

  choose(i) {
    const it = this.items()[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    it.run();
  }

  render(cx) {
    const t = theme();
    const list = this.items();
    return v_flex()
      .id("toolbox")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props()?.overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(Boolean(it.last), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(
              h_flex()
                .id(`tb-${i}`)
                .h(31)
                .px(8)
                .gap(9)
                .rounded(7)
                .items_center()
                .text_color(t.foreground)
                .when(i === this.at, (el) => el.bg(t.selected))
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.choose(i))
                .child(svg(`mods/workspace-chrome/${it.icon}.svg`).size(14).flex_none().text_color(t.muted))
                .child(div().flex_1().child(it.label)),
            ),
        ),
      );
  }
}
