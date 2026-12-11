import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { theme, exec, notify } from "herdr";
import {
  loadConfig,
  saveConfig,
  detectRoots,
  syncOnce,
  readCacheState,
  cacheHtmlPath,
  machineNames,
  readTaskDetails,
  regenerateDashboard,
} from "./ted_source.js";

const STAGE_COLOR = {
  done: "#10b981",
  skipped: "#6b7280",
  deferred: "#d29922",
  awaiting_approval: "#bc8cff",
  in_progress: "#3b82f6",
  blocked: "#ef4444",
  failed: "#ef4444",
  pending: null,
};

// Task statuses derived by the remote orchestrator (see its orchestrator/README.md §2).
const STATUS_LABEL = {
  in_progress: "進行中",
  waiting_merge: "等待合併",
  awaiting_approval: "待核准",
  blocked: "阻塞",
  completed_with_open_items: "已完成（有未解項目）",
  completed: "已完成",
  active: "進行中",
  done: "完成",
};

// Pill colours follow the dashboard HTML's badge classes (b-*).
const PILL_TONE = {
  blocked: ["#ef4444", "#ef444422", "#ef444466"],
  deferred: ["#d29922", "#d2992226", "#d2992266"],
  completed_with_open_items: ["#d29922", "#d2992226", "#d2992266"],
  awaiting_approval: ["#bc8cff", "#bc8cff22", "#bc8cff66"],
};

// panel.ted = per-copy state for the TED section (see initTed).
export function initTed(panel) {
  panel.ted = {
    data: null,
    details: {},
    error: null,
    loading: false,
    open: new Set(),
    busy: false,
    root: null,
    machine: null,
    fingerprint: null,
    checkedAt: null,
    cachePath: null,
    pulled: false,
    settingsOpen: false,
    draft: null,
    rootInput: null,
    cfgText: null,
    detected: [],
    updating: false,
  };
}

function hhmm() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

async function resolveRoot(s, cfg) {
  if (cfg.root) return cfg.root;
  if (s.root) return s.root;
  const found = await detectRoots(cfg.machine);
  if (found.length === 1) return found[0];
  if (found.length === 0) throw new Error(`${cfg.machine} 上找不到 TED（請在設定中指定路徑）`);
  throw new Error(`${cfg.machine} 上找到多個 TED，請在設定中選一個`);
}

// One sync against the source. Returns true when something visible changed.
async function sync(panel, cx) {
  const s = panel.ted;
  if (s.loading) return;
  s.loading = true;
  let changed = false;
  try {
    const { cfg } = await loadConfig();
    const root = await resolveRoot(s, cfg);
    const cache = await readCacheState();
    const r = await syncOnce(cfg, root, cache);
    s.root = root;
    s.machine = cfg.machine;
    s.cachePath = cacheHtmlPath();
    s.checkedAt = hhmm();
    s.pulled = r.pulled;
    if (r.fingerprint !== s.fingerprint || s.error != null || s.data == null || r.pulled) {
      // Artifacts are not in the fingerprint, so re-read them whenever the summary is re-read.
      s.details = await readTaskDetails(cfg.machine, root, r.data.tasks.map((t) => t.id));
      s.data = r.data;
      changed = true;
    }
    s.fingerprint = r.fingerprint;
    s.error = null;
  } catch (err) {
    const msg = String(err?.message || err);
    changed = msg !== s.error;
    s.error = msg;
  } finally {
    s.loading = false;
    if (changed) cx.notify();
  }
  return changed;
}

export function loadTed(panel, cx) {
  cx.spawn(async (cx) => {
    await sync(panel, cx);
  });
}

// Regenerates the source's dashboard first, then syncs so the fresh data and HTML are read.
// Only this button asks for a regeneration; the periodic poll stays read-only.
export function manualUpdate(panel, cx) {
  const s = panel.ted;
  if (s.updating) return;
  s.updating = true;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const { cfg } = await loadConfig();
      const root = await resolveRoot(s, cfg);
      await regenerateDashboard(cfg.machine, root);
      const changed = await sync(panel, cx);
      if (!s.error) {
        notify({
          title: changed ? "TED 已更新" : "Dashboard 已重新產生",
          body: changed
            ? `指紋 ${String(s.fingerprint || "").slice(0, 8)}`
            : "資料沒有變化",
          level: "success",
        });
      }
    } catch (err) {
      notify({ title: "TED 手動更新失敗", body: String(err?.message || err), level: "error" });
    } finally {
      s.updating = false;
      cx.notify();
    }
  });
}

export function openTedDashboard(panel, cx) {
  const s = panel.ted;
  if (s.busy) return;
  s.busy = true;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      await sync(panel, cx);
      if (s.error) throw new Error(s.error);
      // `cmd /c start` fails with "Access is denied" for files on the mapped W: share;
      // rundll32's FileProtocolHandler opens the default browser reliably.
      const opened = await exec("rundll32.exe", ["url.dll,FileProtocolHandler", cacheHtmlPath()], {
        timeout: 10000,
      });
      if (opened.code && opened.code !== 0) {
        notify({
          title: "無法開啟瀏覽器",
          body: (opened.stderr || `exit ${opened.code}`).trim(),
          level: "error",
        });
      }
    } catch (err) {
      notify({ title: "無法開啟 Dashboard", body: String(err?.message || err), level: "error" });
    } finally {
      s.busy = false;
      cx.notify();
    }
  });
}

// ---- settings -------------------------------------------------------------

function openSettings(panel, cx) {
  const s = panel.ted;
  s.settingsOpen = !s.settingsOpen;
  if (!s.settingsOpen) {
    cx.notify();
    return;
  }
  cx.spawn(async (cx) => {
    const { cfg, text } = await loadConfig();
    s.cfgText = text;
    s.draft = { machine: cfg.machine, root: cfg.root || "" };
    s.detected = [];
    if (!s.rootInput) {
      s.rootInput = InputState.new({
        placeholder: "例如 /workspace/honjayt/ted（留空 = 自動偵測）",
        value: s.draft.root,
      });
    } else {
      s.rootInput.set_value(s.draft.root);
    }
    cx.notify();
  });
  cx.notify();
}

function detectAction(panel, cx) {
  const s = panel.ted;
  if (!s.draft) return;
  cx.spawn(async (cx) => {
    try {
      s.detected = await detectRoots(s.draft.machine);
      if (s.detected.length === 1) s.rootInput.set_value(s.detected[0]);
      if (s.detected.length === 0) {
        notify({
          title: "找不到 TED",
          body: `${s.draft.machine} 上沒有 orchestrator/orchestrator.py`,
          level: "warning",
        });
      }
    } catch (err) {
      notify({ title: "自動偵測失敗", body: String(err?.message || err), level: "error" });
    }
    cx.notify();
  });
}

function saveAction(panel, cx) {
  const s = panel.ted;
  if (!s.draft || !s.rootInput) return;
  cx.spawn(async (cx) => {
    try {
      const { cfg } = await loadConfig();
      const next = { ...cfg, machine: s.draft.machine, root: s.rootInput.value().trim() };
      await saveConfig(next, s.cfgText);
      // Re-read so the next save compares against what is on disk now.
      s.cfgText = (await loadConfig()).text;
      s.root = null;
      s.fingerprint = null;
      s.data = null;
      s.error = null;
      s.settingsOpen = false;
      await sync(panel, cx);
    } catch (err) {
      notify({ title: "儲存失敗", body: String(err?.message || err), level: "error" });
    }
    cx.notify();
  });
}

function btn(id, label, t, onClick) {
  return div()
    .id(id)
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
    .on_click(onClick)
    .child(label);
}

function machineChip(panel, name, selected, t) {
  const s = panel.ted;
  return div()
    .id(`ted-m-${name}`)
    .px(7)
    .py(2)
    .rounded(4)
    .border(1)
    .border_color(selected ? t.accent : t.border)
    .bg(selected ? t.accent + "22" : t.surface)
    .text_size(10)
    .text_color(selected ? t.accent : t.muted)
    .cursor_pointer()
    .on_click((_e, cx) => {
      s.draft.machine = name;
      s.detected = [];
      cx.notify();
    })
    .child(name);
}

function settingsBlock(panel, t) {
  const s = panel.ted;
  const names = machineNames();
  return v_flex()
    .gap(6)
    .p(8)
    .rounded(6)
    .bg(t.surface)
    .border(1)
    .border_color(t.border)
    .child(div().text_size(10).text_color(t.dim).child("TED 來源（唯讀：只能在遠端修改，本地只拉取）"))
    .child(
      v_flex()
        .gap(3)
        .child(div().text_size(10).text_color(t.muted).child("機器"))
        .child(h_flex().gap(4).children(names.map((n) => machineChip(panel, n, s.draft.machine === n, t))))
    )
    .child(
      v_flex()
        .gap(3)
        .child(div().text_size(10).text_color(t.muted).child("遠端路徑"))
        .child(
          s.rootInput
            ? Input.new(s.rootInput)
                .h(28)
                .px(8)
                .rounded(6)
                .border(1)
                .border_color(t.input)
                .bg(t.background)
                .text_size(11)
                .text_color(t.foreground)
            : div()
        )
    )
    .child(
      h_flex()
        .gap(5)
        .child(btn("btn-ted-detect", "自動偵測", t, (_e, cx) => detectAction(panel, cx)))
        .child(btn("btn-ted-save", "儲存並同步", t, (_e, cx) => saveAction(panel, cx)))
    )
    .children(
      s.detected.length > 1
        ? [
            div().text_size(10).text_color(t.muted).child("找到多個，點選要用的："),
            ...s.detected.map((p, i) =>
              div()
                .id(`ted-root-${i}`)
                .px(7)
                .py(2)
                .rounded(4)
                .border(1)
                .border_color(t.border)
                .text_size(10)
                .text_color(t.foreground)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  s.rootInput.set_value(p);
                  cx.notify();
                })
                .child(p)
            ),
          ]
        : []
    );
}

// ---- rendering --------------------------------------------------------------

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
  const tone = PILL_TONE[task.status] ?? (task.finished
    ? ["#10b981", "#10b98122", "#10b98155"]
    : [t.accent, t.accent + "22", t.accent + "55"]);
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
        .when(Boolean(task.pb_id) && !task.id.includes(task.pb_id), (r) =>
          r.child(div().text_size(9.5).text_color(t.muted).flex_none().child(`PB ${task.pb_id}`))
        )
        .when(Boolean(task.priority), (r) => r.child(div().text_size(9.5).text_color(t.dim).flex_none().child(task.priority)))
        .when(Boolean(task.type), (r) => r.child(pill(TYPE_LABEL[task.type] || task.type, t.muted, t.surface, t.border)))
        .child(div().flex_1())
        .child(pill(statusText, tone[0], tone[1], tone[2]))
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
          .child(v_flex().gap(0).children(detailBlocks(t, s.details?.[task.id])))
      )
    );
}

const TYPE_LABEL = { issue: "Issue", enhance: "Enhance" };

// Expanded-card sections for what the summary leaves out. The full dashboard keeps
// the complete diffs and topology drawing.
function detailBlocks(t, detail) {
  if (!detail) return [];
  const blocks = [];
  const section = (title, rows) =>
    blocks.push(
      v_flex()
        .gap(3)
        .py(4)
        .child(div().text_size(9.5).font_semibold().text_color(t.muted).child(title))
        .children(rows)
    );

  const todos = detail.code?.todos ?? [];
  if (todos.length > 0) {
    section(
      `待辦 TODO（未解 ${todos.length}）`,
      todos.map((td) =>
        h_flex()
          .gap(6)
          .items_center()
          .child(div().text_size(10).font_semibold().text_color(td.status === "deferred" ? "#d29922" : t.accent).flex_none().child(td.id))
          .child(div().text_size(9.5).text_color(t.dim).flex_none().child(`${td.kind} ${td.priority}`))
          .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.foreground).child(td.title))
          .child(div().text_size(9.5).text_color(td.status === "deferred" ? "#d29922" : t.muted).flex_none().child(td.status))
      )
    );
  }

  const commits = detail.code?.commits ?? [];
  if (commits.length > 0) {
    const fileCount = commits.reduce((n, c) => n + c.files.length, 0);
    const rows = [];
    for (const c of commits) {
      rows.push(div().text_size(9.5).text_color(t.dim).truncate().child(`${c.repo} · ${c.title}`));
      for (const f of c.files) {
        rows.push(
          h_flex()
            .gap(6)
            .pl(8)
            .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.foreground).child(f.path))
            .child(div().text_size(9.5).text_color(t.muted).flex_none().child(f.change))
        );
      }
    }
    const pushText = detail.code?.push_status ? ` · ${detail.code.push_status}` : "";
    section(`程式碼變更（${commits.length} commits · ${fileCount} 檔案${pushText}）`, rows);
  }

  const topo = detail.topology;
  if (topo) {
    const bad = topo.problems;
    const head = `拓撲 ${topo.bmc_ip || ""} · 正常 ${topo.counts.ok} · 異常 ${topo.counts.err} · 警告 ${topo.counts.warn}`;
    section(
      head,
      bad.length === 0
        ? [div().text_size(10).text_color(t.dim).child("沒有異常節點")]
        : bad.slice(0, 8).map((p) =>
            div()
              .text_size(10)
              .text_color(p.status === "err" ? "#ef4444" : "#d29922")
              .truncate()
              .child(`${p.status} · ${p.label}${p.detail ? ` — ${p.detail}` : ""}`)
          )
    );
  }

  if (blocks.length > 0) {
    blocks.push(
      div().text_size(9).text_color(t.dim).child("完整 Diff 與拓撲圖請開啟「完整 Dashboard」")
    );
  }
  return blocks;
}

export function renderTedSection(panel) {
  try {
    return renderTedInner(panel);
  } catch (e) {
    return div().text_size(10).text_color("#ef4444").child("TED render: " + String(e?.stack || e).slice(0, 400));
  }
}

function statusLine(s) {
  const src = s.root ? `${s.machine}:${s.root}` : "尚未偵測";
  const fp = s.fingerprint ? String(s.fingerprint).slice(0, 8) : "–";
  return `來源 ${src} · 檢查 ${s.checkedAt ?? "–"}${s.pulled ? " · 已更新快取" : ""} · 指紋 ${fp}`;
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
          h_flex()
            .gap(5)
            .child(
              btn(
                "btn-ted-update",
                s.updating ? "更新中…" : "手動更新",
                t,
                (_e, cx) => manualUpdate(panel, cx)
              )
            )
            .child(btn("btn-ted-settings", "設定", t, (_e, cx) => openSettings(panel, cx)))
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
                .tooltip("使用本地快取開啟完整 Dashboard（有變化才會重新拉取）")
                .on_click((_e, cx) => openTedDashboard(panel, cx))
                .child(s.busy ? "開啟中…" : "完整 Dashboard ↗")
            )
        )
    )
    .when(s.settingsOpen && Boolean(s.draft), (c) => c.child(settingsBlock(panel, t)))
    .when(Boolean(s.root || s.checkedAt), (c) =>
      c.child(div().text_size(9.5).text_color(t.dim).truncate().child(statusLine(s)))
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
          .child(kpiChip(t, "進行中", k.in_progress ?? 0, t.accent))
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
