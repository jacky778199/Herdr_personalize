import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, appHome, exec, readTextFile, notify } from "herdr";

const STAGE_COLOR = {
  done: "#10b981",
  skipped: "#6b7280",
  in_progress: "#3b82f6",
  blocked: "#ef4444",
  failed: "#ef4444",
  pending: null,
};

const STATUS_LABEL = { active: "進行中", blocked: "BLOCKED", done: "完成", completed: "完成" };

async function readConfig() {
  try {
    const txt = await readTextFile(`${appHome()}/mods/issue-panel/config.json`);
    return JSON.parse(txt) || {};
  } catch {
    return {};
  }
}

async function runPython(args) {
  const script = `${appHome()}/mods/issue-panel/ted_tasks.py`;
  const candidates = [
    ["python", [script, ...args]],
    ["py", ["-3", script, ...args]],
    ["python3", [script, ...args]],
  ];
  for (const [bin, a] of candidates) {
    try {
      const res = await exec(bin, a, { timeout: 10000 });
      if (res.code === 0 && res.stdout?.trim()) return JSON.parse(res.stdout.trim());
    } catch {
      // try next interpreter
    }
  }
  throw new Error("無法執行 ted_tasks.py (需要 python)");
}

// panel.ted = { data, error, loading, open:Set }
export function initTed(panel) {
  panel.ted = { data: null, error: null, loading: false, open: new Set(), busy: false };
}

export function loadTed(panel, cx) {
  const s = panel.ted;
  if (s.loading) return;
  s.loading = true;
  cx.spawn(async (cx) => {
    try {
      const cfg = await readConfig();
      const args = cfg?.ted_root ? ["--root", cfg.ted_root] : [];
      s.data = await runPython(args);      s.error = null;
    } catch (err) {
      s.error = String(err?.message || err);    } finally {
      s.loading = false;
      cx.notify();
    }
  });
}

export function openTedDashboard(panel, cx) {
  const s = panel.ted;
  if (s.busy || !s.data) return;
  s.busy = true;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const root = s.data.root;
      // Refresh the HTML first so it matches what the panel shows.
      for (const bin of ["python", "py"]) {
        try {
          const a = bin === "py" ? ["-3"] : [];
          const r = await exec(bin, [...a, `${root}/orchestrator/orchestrator.py`, "dashboard"], { timeout: 60000 });
          if (r.code === 0) break;
        } catch {
          // try next
        }
      }
      await exec("cmd", ["/c", "start", "", s.data.dashboard], { timeout: 10000 });
    } catch (err) {
      notify({ title: "無法開啟 Dashboard", body: String(err?.message || err), level: "error" });
    } finally {
      s.busy = false;
      loadTed(panel, cx);
      cx.notify();
    }
  });
}

function pill(text, fg, bg, border) {
  return div()
    .px(6)
    .py(1)
    .rounded(999)
    .bg(bg)
    .border(1)
    .border_color(border)
    .text_size(9.5)
    .font_semibold()
    .text_color(fg)
    .flex_none()
    .child(text);
}

function kpiChip(t, label, value, color) {
  return v_flex()
    .flex_1()
    .min_w(0)
    .px(8)
    .py(5)
    .gap(1)
    .rounded(6)
    .bg(t.surface)
    .border(1)
    .border_color(t.border)
    .child(div().text_size(9).text_color(t.dim).truncate().child(label))
    .child(div().text_size(17).font_semibold().text_color(color).child(String(value)));
}

function stepper(t, task) {
  return h_flex()
    .gap(3)
    .children(
      task.stages.map((st, i) => {
        const color = STAGE_COLOR[st.status] ?? t.border;
        const isCur = i === task.current_index;
        return div()
          .flex_1()
          .min_w(0)
          .h(isCur ? 6 : 4)
          .rounded(3)
          .bg(color);
      })
    );
}

function taskCard(panel, task, t) {
  const s = panel.ted;
  const open = s.open.has(task.id);
  const need = task.attention.length > 0;
  const blocked = task.status === "blocked";
  const accent = need ? "#ef4444" : task.finished ? "#10b981" : t.accent;
  const statusText = STATUS_LABEL[task.status] || task.status.toUpperCase();

  return v_flex()
    .id(`ted-task-${task.id}`)
    .p(9)
    .gap(6)
    .rounded(7)
    .bg(t.surface)
    .border(1)
    .border_color(need ? "#ef444466" : t.border)
    .cursor_pointer()
    .hover((h) => h.bg(t.hover))
    .on_click((_e, cx) => {
      if (s.open.has(task.id)) s.open.delete(task.id);
      else s.open.add(task.id);
      cx.notify();
    })
    .child(
      h_flex()
        .gap(6)
        .items_center()
        .child(div().text_size(11).font_semibold().text_color(accent).flex_none().child(task.id))
        .when(Boolean(task.priority), (r) => r.child(div().text_size(9.5).text_color(t.dim).flex_none().child(task.priority)))
        .child(div().flex_1())
        .child(
          blocked
            ? pill(statusText, "#ef4444", "#ef444422", "#ef444466")
            : task.finished
              ? pill(statusText, "#10b981", "#10b98122", "#10b98155")
              : pill(statusText, t.accent, t.accent + "22", t.accent + "55")
        )
    )
    .child(div().text_size(11).text_color(t.foreground).when(!open, (x) => x.truncate()).child(task.title))
    .when(task.stages.length > 0, (c) => c.child(stepper(t, task)))
    .child(
      h_flex()
        .gap(6)
        .items_center()
        .child(
          div()
            .text_size(10)
            .text_color(t.muted)
            .flex_1()
            .min_w(0)
            .truncate()
            .child(`${task.done_count}/${task.stages.length} · ${task.current_name || "尚未開始"}`)
        )
        .when(task.mr_count > 0, (r) => r.child(div().text_size(9.5).text_color(t.dim).flex_none().child(`MR ${task.mr_count}`)))
    )
    .when(need, (c) =>
      c.child(
        v_flex()
          .gap(2)
          .px(7)
          .py(4)
          .rounded(5)
          .bg("#ef444418")
          .children(task.attention.map((r) => div().text_size(10.5).text_color("#ef4444").child(`⚠ ${r}`)))
      )
    )
    .when(open, (c) =>
      c.child(
        v_flex()
          .gap(3)
          .child(div().h(1).bg(t.border))
          .children(
            task.stages.map((st, i) => {
              const color = STAGE_COLOR[st.status] ?? t.dim;
              return v_flex()
                .gap(1)
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(div().size(7).rounded(4).flex_none().bg(color))
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(10.5)
                        .when(i === task.current_index, (x) => x.font_semibold())
                        .text_color(st.status === "pending" ? t.dim : t.foreground)
                        .child(`${i + 1}. ${st.name}`)
                    )
                    .child(div().text_size(9.5).text_color(color).flex_none().child(st.status))
                )
                .when(Boolean(st.note) && st.status !== "pending", (r) =>
                  r.child(div().pl(13).text_size(9.5).text_color(t.dim).truncate().child(st.note))
                );
            })
          )
      )
    );
}

export function renderTedSection(panel) {
  try {
    return renderTedInner(panel);
  } catch (e) {
    return div().text_size(10).text_color('#ef4444').child('TED render: ' + String(e?.stack || e).slice(0, 400));
  }
}

function renderTedInner(panel) {
  const t = theme();
  const s = panel.ted;
  const d = s.data;
  const k = d?.kpi;
  const needTasks = (d?.tasks ?? []).filter((x) => x.attention.length > 0);

  return v_flex()
    .gap(6)
    .child(
      h_flex()
        .justify_between()
        .items_center()
        .child(div().font_semibold().text_size(11.5).child("TED 任務"))
        .child(
          div()
            .id("btn-ted-dashboard")
            .px(7)
            .py(2)
            .rounded(4)
            .bg(t.accent + "22")
            .border(1)
            .border_color(t.accent + "66")
            .text_size(10)
            .font_medium()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((h) => h.bg(t.accent + "33"))
            .tooltip("更新並以瀏覽器開啟完整 Dashboard")
            .on_click((_e, cx) => openTedDashboard(panel, cx))
            .child(s.busy ? "開啟中…" : "完整 Dashboard ↗")
        )
    )
    .when(Boolean(s.error), (c) =>
      c.child(div().text_size(10.5).text_color("#ef4444").child(`TED 讀取失敗: ${s.error}`))
    )
    .when(Boolean(d?.errors?.length), (c) =>
      c.child(div().text_size(10).text_color("#f59e0b").truncate().child(d.errors.join(" | ")))
    )
    .when(Boolean(k), (c) =>
      c.child(
        h_flex()
          .gap(5)
          .child(kpiChip(t, "需要你", k.attention, k.attention > 0 ? "#ef4444" : t.dim))
          .child(kpiChip(t, "進行中", k.active, t.accent))
          .child(kpiChip(t, "Blocked", k.blocked, k.blocked > 0 ? "#f59e0b" : t.dim))
          .child(kpiChip(t, "總數", k.total, t.foreground))
      )
    )
    .when(needTasks.length > 0, (c) =>
      c.child(
        div()
          .px(8)
          .py(5)
          .rounded(6)
          .bg("#ef444422")
          .border(1)
          .border_color("#ef444466")
          .text_size(11)
          .font_semibold()
          .text_color("#ef4444")
          .child(`⚠ ${needTasks.length} 個任務需要你處理: ${needTasks.map((x) => x.id).join(", ")}`)
      )
    )
    .when(d && d.tasks.length === 0 && !s.error, (c) =>
      c.child(div().text_size(10.5).text_color(t.dim).child("尚無 TED 任務"))
    )
    .children((d?.tasks ?? []).map((task) => taskCard(panel, task, t)));
}




