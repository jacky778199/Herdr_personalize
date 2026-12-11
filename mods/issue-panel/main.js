import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import {
  theme,
  run,
  exec,
  hc,
  appHome,
  props,
  checking,
  openOverlay,
  closeOverlay,
  agents,
  terminals,
  panes,
  spaces,
  focused,
  watchFolder,
  window,
  shared,
  setShared,
  readTextFile,
  writeTextFile,
  notify,
} from "herdr";
import { initTed, loadTed, renderTedSection } from "./ted_view.js";
import { loadConfig } from "./ted_source.js";

const AGENT_CHOICES = [
  { id: "agy", label: "AGY", argv: ["agy"] },
  { id: "cursor", label: "Cursor", argv: ["agent"] },
  { id: "pi", label: "PI", argv: ["pi"] },
];
const AGENT_SHARED_KEY = "issue-panel.default-agent";

function defaultAgentId() {
  const v = shared?.(AGENT_SHARED_KEY);
  return AGENT_CHOICES.some((a) => a.id === v) ? v : "agy";
}

function agentChoice(id) {
  return AGENT_CHOICES.find((a) => a.id === id) || AGENT_CHOICES[0];
}

const STAGES = [
  { num: 1, label: "1.偵察" },
  { num: 2, label: "2.計畫/實作" },
  { num: 3, label: "3.測試" },
  { num: 4, label: "4.審查" },
  { num: 5, label: "5.交付" },
];

function normPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function projectName(cwd) {
  if (!cwd) return "未偵測到工作區";
  const parts = String(cwd).replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function shortTime(tsStr) {
  if (!tsStr) return "";
  const m = String(tsStr).match(/\d{2}-\d{2}\s+(\d{2}:\d{2})/);
  return m ? m[1] : String(tsStr).slice(11, 16) || tsStr;
}

function statusStyle(status, t) {
  const s = String(status || "UNKNOWN").toUpperCase();
  if (s === "DONE") return { label: "DONE", fg: "#10b981", bg: "#10b98122", border: "#10b98155" };
  if (s === "NEED_HUMAN") return { label: "NEED_HUMAN", fg: "#ef4444", bg: "#ef444422", border: "#ef444466" };
  if (s === "WAITING_REVIEW") return { label: "等待你審核", fg: "#f59e0b", bg: "#f59e0b22", border: "#f59e0b66" };
  if (s === "BLOCKED") return { label: "BLOCKED", fg: "#f59e0b", bg: "#f59e0b22", border: "#f59e0b55" };
  if (s === "IN_PROGRESS") return { label: "IN_PROGRESS", fg: t.accent, bg: t.accent + "22", border: t.accent + "55" };
  return { label: s, fg: t.muted, bg: t.surface, border: t.border };
}

function agentDotColor(status, t) {
  if (status === "working") return t.working ?? "#3b82f6";
  if (status === "blocked") return t.blocked ?? "#ef4444";
  if (status === "done") return t.done ?? "#10b981";
  return t.dim;
}

function detectWorkspace() {
  try {
    const space = spaces().find((s) => s.active) ?? null;
    const f = focused?.() ?? null;
    const paneList = panes?.() ?? [];
    const pane = f?.pane ? paneList.find((p) => p.pane === f.pane) : null;
    const cwd = pane?.cwd || f?.cwd || space?.folder || paneList[0]?.cwd || "";
    return { cwd, space };
  } catch {
    return { cwd: "", space: null };
  }
}

function waitMs(cx, ms) {
  return new Promise((resolve) => cx.timer.after(ms, () => resolve()));
}

async function pollUntil(cx, predicate, maxAttempts = 30, intervalMs = 100) {
  for (let i = 0; i < maxAttempts; i++) {
    const val = predicate();
    if (val) return val;
    await waitMs(cx, intervalMs);
  }
  return null;
}

const TEMPLATE_TO_ROLE = {
  lead: "lead",
  investigator: "inv",
  implementer: "dev",
  qa: "qa",
  reporter: "rel",
};

const ROLE_TO_TEMPLATE = {
  lead: "lead",
  inv: "investigator",
  dev: "implementer",
  qa: "qa",
  rel: "reporter",
};

const ROLE_ORDER = { lead: 0, inv: 1, dev: 2, qa: 3, rel: 4 };

// Role that works in each stage, and the shared slot it takes over when the stage starts.
const STAGE_PRIMARY_ROLE = { 1: "inv", 2: "dev", 3: "qa", 5: "rel" };
const ROLE_SLOT = { inv: "rightTop", rel: "rightTop", dev: "rightBottom", qa: "rightBottom" };
const BREAKER_LABEL = {
  inv: "偵察重試",
  dev_qa: "實作/測試重試",
  review: "Code Review 重試",
  status: "NEED_HUMAN",
};
const ROLE_AGENT_STATE = {
  working: "執行中",
  blocked: "需要你",
  done: "已完成",
  idle: "待命",
  none: "未啟動",
};

function sanitizeTeamId(raw) {
  const s = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "team-1";
}

function matchTerminalRole(t) {
  const labelRole = String(t?.labels?.role || "").toLowerCase();
  if (ROLE_TO_TEMPLATE[labelRole]) return labelRole;

  const tpl = String(t?.template || "").toLowerCase();
  if (TEMPLATE_TO_ROLE[tpl]) return TEMPLATE_TO_ROLE[tpl];

  const hay = [t?.name, t?.template, t?.agent, t?.title, t?.program?.name]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (!hay) return null;
  if (/\blead\b/.test(hay)) return "lead";
  if (/\binv\b/.test(hay)) return "inv";
  if (/\brel\b/.test(hay)) return "rel";
  if (/\bdev\b/.test(hay)) return "dev";
  if (/\bqa\b/.test(hay)) return "qa";
  return null;
}

function resolveTerminalTeam(t, termByAddr) {
  const visited = new Set();
  let cur = t;
  let leadAncestor = null;
  while (cur && !visited.has(cur.address)) {
    visited.add(cur.address);
    if (cur.labels?.team) {
      return String(cur.labels.team);
    }
    if (!leadAncestor && matchTerminalRole(cur) === "lead") {
      leadAncestor = cur;
    }
    cur = cur.parent ? termByAddr.get(cur.parent) : null;
  }
  if (leadAncestor) {
    return leadAncestor.name || leadAncestor.address;
  }
  if (matchTerminalRole(t) !== null) {
    return "default-team";
  }
  return null;
}

function groupWorkspaceTeams(wsTerms, selectedIssueId) {
  const termByAddr = new Map(wsTerms.map((t) => [t.address, t]));
  const groups = new Map();

  for (const t of wsTerms) {
    const teamKey = resolveTerminalTeam(t, termByAddr);
    if (!teamKey) continue;
    if (!groups.has(teamKey)) {
      groups.set(teamKey, []);
    }
    groups.get(teamKey).push(t);
  }

  // If there's an unlabelled "default-team" and exactly one other named team, merge orphans into it
  if (groups.has("default-team") && groups.size === 2) {
    const otherKey = [...groups.keys()].find((k) => k !== "default-team");
    const orphans = groups.get("default-team");
    groups.get(otherKey).push(...orphans);
    groups.delete("default-team");
  }

  const currentTeamId = selectedIssueId ? sanitizeTeamId(`issue-${selectedIssueId}`) : null;

  const teams = [...groups.entries()].map(([id, members]) => {
    members.sort((a, b) => {
      const ra = ROLE_ORDER[matchTerminalRole(a)] ?? 99;
      const rb = ROLE_ORDER[matchTerminalRole(b)] ?? 99;
      if (ra !== rb) return ra - rb;
      return String(a.name || a.address).localeCompare(String(b.name || b.address));
    });
    const isCurrent = Boolean(
      (currentTeamId && id === currentTeamId) ||
        (!currentTeamId && groups.size === 1)
    );
    return {
      id,
      label: id === "default-team" ? "Default Team" : id,
      members,
      isCurrent,
    };
  });

  teams.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return teams;
}

async function execParser(script, extraArgs) {
  const candidates = [
    { bin: "python", args: [script, ...extraArgs] },
    { bin: "py", args: ["-3", script, ...extraArgs] },
    { bin: "python3", args: [script, ...extraArgs] },
  ];
  const errors = [];
  for (const c of candidates) {
    try {
      const res = await exec(c.bin, c.args, { timeout: 10000 });
      if (res.code === 0 && res.stdout?.trim()) {
        return { ok: true, res };
      }
      const detail = res.stderr?.trim() || res.stdout?.trim() || `exit ${res.code}`;
      errors.push(`${c.bin}: ${detail}`);
      // If script itself returned JSON error (e.g. path traversal), don't retry other pythons
      if (res.stdout?.trim().startsWith("{")) {
        return { ok: false, res, error: detail };
      }
    } catch (err) {
      errors.push(`${c.bin}: ${String(err)}`);
    }
  }
  return { ok: false, res: null, error: errors.join(" | ") || "無法執行 python parser.py" };
}

function parseMarkdownBlocks(text) {
  const lines = String(text || "").split(/\r?\n/);
  const blocks = [];
  let inCode = false;
  let codeLang = "";
  let codeLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length > 0) {
      blocks.push({ type: "para", text: paraLines.join("\n") });
      paraLines = [];
    }
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      flushPara();
      if (!inCode) {
        inCode = true;
        codeLang = trimmed.slice(3).trim();
        codeLines = [];
      } else {
        blocks.push({ type: "code", lang: codeLang, text: codeLines.join("\n") });
        inCode = false;
        codeLang = "";
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(raw);
      continue;
    }

    if (!trimmed) {
      flushPara();
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushPara();
      blocks.push({ type: "hr" });
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      flushPara();
      blocks.push({ type: "heading", level: hMatch[1].length, text: hMatch[2] });
      continue;
    }

    if (trimmed.startsWith(">")) {
      flushPara();
      blocks.push({ type: "quote", text: trimmed.replace(/^>\s?/, "") });
      continue;
    }

    const listMatch = raw.match(/^(\s*)([-*]|\d+\.)\s+(.+)$/);
    if (listMatch) {
      flushPara();
      const indent = Math.min(24, Math.floor((listMatch[1]?.length || 0) / 2) * 10);
      blocks.push({
        type: "list",
        bullet: listMatch[2],
        indent,
        text: listMatch[3],
      });
      continue;
    }

    paraLines.push(raw);
  }

  if (inCode && codeLines.length > 0) {
    blocks.push({ type: "code", lang: codeLang, text: codeLines.join("\n") });
  }
  flushPara();
  return blocks;
}

export default class IssuePanel extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.isDetail = p.mode === "detail";
    this.isTeam = p.page === "team";
    this.cwd = p.cwd || detectWorkspace().cwd;
    this.selectedIssueId = p.issueId ?? null;
    this.data = null;
    this.loading = false;
    this.error = null;
    this.lastSyncAt = "";

    // Detail dialog state
    this.docName = p.docName || "00_board.md";
    this.docsList = p.docs ?? [];
    this.issueTitle = p.issueTitle || "";
    this.docContent = "";
    this.docPath = "";
    this.docUpdatedAt = "";
    this.docLineCount = 0;
    this.docLoading = false;
    this.docError = null;
    this.copiedKind = null;

    // Watcher & 3-pane layout state
    this._watchingDir = null;
    this._watchGen = 0;
    this._watcher = null;
    this._debouncePending = false;
    this._agentSig = "";
    this.threePanes = null;
    this.buildingLayout = false;
    this.layoutStatus = "";
    this.collapsedTeams = new Set();
    this.autoSwitch = true;
    this._autoKey = null;
    this._excludeDone = new Set();

    if (this.isDetail) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (!checking() && this.cwd && this.selectedIssueId && this.docName) {
        this.loadDoc(this.docName, cx);
      }
      return;
    }

    initTed(this);
    if (!checking()) {
      this.loadWorkspace(cx);
      if (!this.isTeam) {
        loadTed(this, cx);
        // The poll interval comes from config.json (poll_seconds), read once at start.
        cx.spawn(async (cx) => {
          const { cfg } = await loadConfig();
          const seconds = Math.max(10, Number(cfg.poll_seconds) || 40);
          cx.timer.every(seconds * 1000, (cx) => {
            if (window()?.active) loadTed(this, cx);
          });
        });
      }
      if (this.isTeam) this.ensureWatcher(cx);
      cx.timer.every(3000, (cx) => this.tick(cx));
    }
  }

  tick(cx) {
    if (!window().active) return;
    const { cwd } = detectWorkspace();
    if (cwd && normPath(cwd) !== normPath(this.cwd)) {
      this.cwd = cwd;
      this.selectedIssueId = null;
      this.ensureWatcher(cx);
      this.loadWorkspace(cx);
      return;
    }
    if (this.isTeam) {
      const picked = shared?.("issue-panel.selected");
      if (picked && picked !== this.selectedIssueId) {
        this.selectedIssueId = picked;
        this.loadWorkspace(cx);
        return;
      }
    }
    const sig = this.computeAgentSig();
    if (sig !== this._agentSig) {
      this._agentSig = sig;
      cx.notify();
    }
    if (this.isTeam) this.autoSwitchSlots();
  }

  stageKey() {
    const cur = this.data?.current;
    return cur ? `${cur.id}:${cur.stage}` : null;
  }

  // Show the stage's role in its shared slot, only when the stage changes.
  autoSwitchSlots() {
    const key = this.stageKey();
    if (!key || key === this._autoKey) return;
    const tp = this.activeThreePanes();
    if (!tp) return;
    this._autoKey = key;
    if (!this.autoSwitch) return;
    const cur = this.data.current;
    const role = STAGE_PRIMARY_ROLE[cur.stage];
    if (!role) return;
    const term = this.findRoleTerminal([role], this.currentTeamMembers());
    if (term?.address) run("terminal.show", { terminal: term.address, pane: tp[ROLE_SLOT[role]] });
  }

  // On circuit breaker, tell this team's working agents to stop (once per issue + counts).
  checkBreaker(cx) {
    const cur = this.data?.current;
    if (!cur?.circuit_breaker) return;
    const key = `issue-panel.breaker.${this.cwd}.${cur.id}.${cur.retries?.inv}.${cur.retries?.dev_qa}.${cur.retries?.review}.${cur.status}`;
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "1");
    } catch {
      if (this._breakerKey === key) return;
      this._breakerKey = key;
    }
    const sources = (cur.breaker_source ?? []).map((s) => BREAKER_LABEL[s] || s).join("、");
    notify?.({
      title: `Issue ${cur.id} 已熔斷`,
      body: `${sources || "重試上限"}，已通知 agent 停止，等待人工`,
      level: "warning",
    });
    const members = this.currentTeamMembers();
    const working = new Set((agents?.() ?? []).filter((a) => a.status === "working").map((a) => a.address));
    cx.spawn(async () => {
      for (const m of members) {
        if (!working.has(m.address)) continue;
        try {
          await hc(["send", m.address, "<停止：已熔斷，等待人工>"]);
        } catch {
          // ignore: agent may have exited
        }
      }
    });
  }

  // Keep .ai_team/ out of the target repo's git status without touching its .gitignore.
  async ensureAiTeamExcluded(cwd) {
    if (!cwd || this._excludeDone.has(cwd)) return;
    this._excludeDone.add(cwd);
    try {
      const r = await exec("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, timeout: 5000 });
      if (r.code !== 0 || !r.stdout?.trim()) return;
      let file = r.stdout.trim();
      if (!/^([a-zA-Z]:)?[\\/]/.test(file)) file = `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${file}`;
      const cur = (await readTextFile(file)) ?? null;
      if (cur !== null && /^\/?\.ai_team\/?\s*$/m.test(cur)) return;
      const sep = cur && !cur.endsWith("\n") ? "\n" : "";
      await writeTextFile(file, `${cur ?? ""}${sep}.ai_team/\n`, cur);
    } catch {
      // not a git repo or not writable: skip
    }
  }

  computeAgentSig() {
    try {
      const aList = agents?.() ?? [];
      const tList = terminals?.() ?? [];
      const aSig = aList.map((a) => `${a.address}:${a.status}:${a.pane ?? ""}`).join("|");
      const tSig = tList
        .filter((t) => t.state === "live")
        .map((t) => `${t.address}:${t.pane ?? ""}:${t.status ?? ""}:${t.name ?? ""}`)
        .join("|");
      return `${aSig}#${tSig}`;
    } catch {
      return "";
    }
  }

  stopWatcher() {
    this._watchGen += 1;
    this._watchingDir = null;
    this._debouncePending = false;
    if (this._watcher) {
      try {
        this._watcher.cancel();
      } catch {
        // ignore
      }
      this._watcher = null;
    }
  }

  ensureWatcher(cx) {
    if (!this.cwd || checking()) return;
    const aiTeamDir = `${this.cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/.ai_team`;
    if (this._watchingDir === aiTeamDir) return;
    this.stopWatcher();
    this._watchingDir = aiTeamDir;
    const gen = ++this._watchGen;

    cx.spawn(async (cx) => {
      for (;;) {
        if (this._watchGen !== gen) break;
        try {
          const w = watchFolder(aiTeamDir);
          this._watcher = w;
          const changed = await w;
          if (this._watchGen !== gen) break;
          if (!changed || changed.length === 0) break;
          this.scheduleReload(cx, gen);
        } catch {
          break;
        }
      }
    });
  }

  scheduleReload(cx, gen) {
    if (this._debouncePending || this._watchGen !== gen) return;
    this._debouncePending = true;
    cx.timer.after(300, (cx) => {
      this._debouncePending = false;
      if (this._watchGen !== gen) return;
      this.loadWorkspace(cx);
    });
  }

  loadWorkspace(cx) {
    if (!this.isTeam) return;
    if (this.loading) return;
    if (!this.cwd) {
      this.cwd = detectWorkspace().cwd;
    }
    if (!this.cwd) {
      this.data = null;
      this.error = null;
      cx.notify();
      return;
    }

    this.loading = true;
    this.error = null;
    cx.notify();

    const targetCwd = this.cwd;
    const targetIssue = this.selectedIssueId;

    cx.spawn(async (cx) => {
      try {
        const script = `${appHome()}/mods/issue-panel/parser.py`;
        const args = ["--cwd", targetCwd];
        if (targetIssue) {
          args.push("--issue", targetIssue);
        }
        const execOut = await execParser(script, args);
        if (execOut.ok && execOut.res) {
          const parsed = JSON.parse(execOut.res.stdout.trim());
          if (parsed?.ok) {
            this.data = parsed;
            if (parsed.selected_issue_id) {
              this.selectedIssueId = parsed.selected_issue_id;
            }
            const now = new Date();
            this.lastSyncAt = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
            this.error = null;
            this.ensureWatcher(cx);
            if (this.isTeam) {
              this.checkBreaker(cx);
              this.loadPushInfo(cx);
            }
          } else {
            this.error = parsed?.error || "解析 Issue 狀態失敗";
          }
        } else {
          this.error = execOut.error || "執行 parser.py 失敗";
        }
      } catch (err) {
        this.error = String(err);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  loadDoc(docName, cx) {
    if (!this.cwd || !this.selectedIssueId || !docName) return;
    this.docName = docName;
    this.docLoading = true;
    this.docError = null;
    cx.notify();

    const targetCwd = this.cwd;
    const targetIssue = this.selectedIssueId;

    cx.spawn(async (cx) => {
      try {
        const script = `${appHome()}/mods/issue-panel/parser.py`;
        const execOut = await execParser(script, [
          "--cwd",
          targetCwd,
          "--issue",
          targetIssue,
          "--doc",
          docName,
        ]);
        if (execOut.ok && execOut.res) {
          const parsed = JSON.parse(execOut.res.stdout.trim());
          if (parsed?.ok) {
            this.docContent = parsed.content ?? "";
            this.docPath = parsed.path ?? "";
            this.docUpdatedAt = parsed.updated_at ?? "";
            this.docLineCount = parsed.line_count ?? 0;
            this.docError = null;
          } else {
            this.docError = parsed?.error || "無法讀取文件";
          }
        } else {
          let errMsg = execOut.error || "讀取文件失敗";
          try {
            const rawOut = execOut.res?.stdout?.trim();
            if (rawOut) {
              const errJson = JSON.parse(rawOut);
              if (errJson?.error) errMsg = errJson.error;
            }
          } catch {
            // ignore
          }
          this.docError = errMsg;
        }
      } catch (err) {
        this.docError = String(err);
      } finally {
        this.docLoading = false;
        cx.notify();
      }
    });
  }

  openDetailDialog(docName) {
    const cur = this.data?.current;
    if (!cur) return;
    openOverlay({
      mod: "issue-panel",
      kind: "dialog",
      width: 0.88,
      height: 0.94,
      props: {
        mode: "detail",
        cwd: this.cwd,
        issueId: cur.id,
        issueTitle: cur.title,
        docName,
        docs: cur.docs ?? [],
      },
    });
  }

  copyText(kind, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedKind = kind;
    cx.notify();
    cx.timer.after(1800, (cx) => {
      if (this.copiedKind === kind) {
        this.copiedKind = null;
        cx.notify();
      }
    });
  }

  workspaceAgents() {
    try {
      const agentList = agents?.() ?? [];
      const paneList = panes?.() ?? [];
      const paneById = new Map(paneList.map((p) => [p.pane, p]));
      const curNorm = normPath(this.cwd);
      const matched = agentList.filter((a) => {
        const p = a.pane ? paneById.get(a.pane) : null;
        const aCwd = normPath(p?.cwd || a.cwd || "");
        if (!curNorm || !aCwd) return false;
        return aCwd === curNorm || aCwd.startsWith(`${curNorm}/`) || curNorm.startsWith(`${aCwd}/`);
      });
      if (matched.length > 0) return matched;
      const space = spaces().find((s) => s.active);
      if (space) {
        return agentList.filter((a) => a.space === space.id);
      }
      return agentList.slice(0, 6);
    } catch {
      return [];
    }
  }

  workspaceTerminals() {
    try {
      const allLive = (terminals?.() ?? []).filter((t) => t.state === "live");
      const paneList = panes?.() ?? [];
      const paneById = new Map(paneList.map((p) => [p.pane, p]));
      const agentAddrs = new Set(this.workspaceAgents().map((a) => a.address));
      const curNorm = normPath(this.cwd);

      const matchesCwd = (c) => {
        const n = normPath(c);
        if (!curNorm || !n) return false;
        return n === curNorm || n.startsWith(`${curNorm}/`) || curNorm.startsWith(`${n}/`);
      };

      const included = new Set();
      for (const t of allLive) {
        const p = t.pane ? paneById.get(t.pane) : null;
        if (matchesCwd(t.cwd) || matchesCwd(p?.cwd) || agentAddrs.has(t.address)) {
          included.add(t.address);
        }
      }

      // Include child sub-terminals via parent tree
      let added = true;
      while (added) {
        added = false;
        for (const t of allLive) {
          if (!included.has(t.address) && t.parent && included.has(t.parent)) {
            included.add(t.address);
            added = true;
          }
        }
      }

      return allLive.filter((t) => included.has(t.address));
    } catch {
      return [];
    }
  }

  activeThreePanes() {
    if (!this.threePanes) return null;
    const paneList = panes?.() ?? [];
    const liveIds = new Set(paneList.map((p) => p.pane));
    const { left, rightTop, rightBottom } = this.threePanes;
    if (!liveIds.has(left) || !liveIds.has(rightTop) || !liveIds.has(rightBottom)) {
      return null;
    }
    return this.threePanes;
  }

  targetPaneForRole(role) {
    const tp = this.activeThreePanes();
    if (tp) {
      if (role === "inv" || role === "rel") return tp.rightTop;
      if (role === "dev" || role === "qa") return tp.rightBottom;
      if (role === "lead") return tp.left;
    }
    const f = focused?.() ?? null;
    if (f?.pane) return f.pane;
    const paneList = panes?.() ?? [];
    return paneList[0]?.pane ?? null;
  }

  findRoleTerminal(roleCandidates, wsTerms) {
    const list = wsTerms ?? this.workspaceTerminals();
    for (const role of roleCandidates) {
      const hit = list.find((t) => matchTerminalRole(t) === role);
      if (hit) return hit;
    }
    return null;
  }

  currentTeamId(wsTerms) {
    if (this.selectedIssueId) {
      return sanitizeTeamId(`issue-${this.selectedIssueId}`);
    }
    const teams = groupWorkspaceTeams(wsTerms ?? this.workspaceTerminals(), null);
    if (teams.length > 0) return teams[0].id;
    return "team-1";
  }

  currentTeamMembers(wsTerms) {
    const list = wsTerms ?? this.workspaceTerminals();
    const teams = groupWorkspaceTeams(list, this.selectedIssueId);
    const targetId = this.currentTeamId(list);
    const exact = teams.find((tm) => tm.id === targetId);
    if (exact) return exact.members;
    // If no issue-specific team exists yet and there's a single unlabelled legacy team, reuse it
    if (teams.length === 1 && !teams[0].id.startsWith("issue-")) {
      return teams[0].members;
    }
    return [];
  }

  uniqueTerminalName(baseName) {
    const clean = sanitizeTeamId(baseName).slice(0, 28);
    const liveNames = new Set(
      (terminals?.() ?? [])
        .filter((t) => t.state === "live" && t.name)
        .map((t) => String(t.name).toLowerCase())
    );
    if (!liveNames.has(clean)) return clean;
    for (let i = 2; i < 100; i++) {
      const candidate = `${clean.slice(0, 32 - String(i).length - 1)}-${i}`;
      if (!liveNames.has(candidate)) return candidate;
    }
    return `${clean.slice(0, 24)}-${Date.now().toString(36).slice(-6)}`;
  }

  async spawnTeamAgent(cx, { role, teamId, cwd, parentAddr, quietParent }) {
    if (role === "lead" && !parentAddr) {
      // A parentless terminal has no pane in Herdr, so terminal.show can't place it.
      // Hang the lead under the left pane's shell; --no-notify keeps hc from typing into it.
      const leftPane = this.threePanes?.left;
      parentAddr = (panes?.() ?? []).find((p) => p.pane === leftPane)?.terminal || null;
      quietParent = true;
    }
    if (!ROLE_TO_TEMPLATE[role] || !cwd) return null;
    const name = this.uniqueTerminalName(`${teamId}-${role}`);
    const args = [
      "run",
      "--bg",
      "--json",
      "--cwd",
      cwd,
      "--name",
      name,
      "--label",
      `team=${teamId}`,
      "--label",
      `role=${role}`,
    ];
    if (parentAddr) {
      args.push("--parent", parentAddr, "--outlive-parent");
      if (quietParent) args.push("--no-notify");
    } else {
      args.push("--no-parent");
    }
    const choice = agentChoice(defaultAgentId());
    // Plain launch: `hc run <template>` needs `sh` (absent on Windows). The role prompt
    // (templates/roles/<role>.md, made by install-templates.ps1) is sent once the agent is ready.
    const issueId = this.selectedIssueId || this.data?.current?.id || null;
    const issueDir = issueId ? `.ai_team/issue_${issueId}` : ".ai_team/issue_<ID>";
    const task =
      role === "lead"
        ? `你是 team ${teamId} 的 lead。Issue 目錄：${issueDir}。先讀 00_board.md（沒有就建立），` +
          `再向使用者確認任務目標。inv/dev/qa/rel 等 agent 會由面板啟動（label role=inv|dev|qa|rel），用 hc ls 查它們的位址並用 hc send 派工。`
        : `你是 team ${teamId} 的 ${role}。Issue 目錄：${issueDir}。等 lead 派工；` +
          (parentAddr ? `回報用：hc send ${parentAddr} "<摘要>"。` : "");
    args.push("--label", `agent=${choice.id}`, "--", ...choice.argv);

    const res = await hc(args);
    if (res.code !== 0) {
      throw new Error(res.stderr?.trim() || res.stdout?.trim() || `hc run ${choice.argv[0]} 失敗 (${res.code})`);
    }
    let addr = null;
    try {
      const parsed = JSON.parse(res.stdout?.trim() || "{}");
      addr = parsed?.address || parsed?.terminal?.address || parsed?.id || null;
    } catch {
      // ignore JSON parse error; fall back to name lookup
    }

    const found = await pollUntil(
      cx,
      () => {
        const list = (terminals?.() ?? []).filter((t) => t.state === "live");
        return list.find((t) => (addr && t.address === addr) || t.name === name) || null;
      },
      30,
      100
    );
    // Deliver the role prompt + first task in the background once the agent has booted,
    // so the pane is connected right away.
    cx.spawn(async (cx) => {
    try {
      const roleFile = `${appHome()}/mods/issue-panel/templates/roles/${ROLE_TO_TEMPLATE[role]}.md`.replace(/\\/g, "/");
      let prompt = await readTextFile(roleFile);
      if (!prompt) {
        // Fallback: read through PowerShell
        const r = await exec("powershell.exe", ["-NoProfile", "-Command", `Get-Content -Raw -Encoding UTF8 -LiteralPath '${roleFile}'`]);
        prompt = r.stdout;
      }
      if (!prompt || !prompt.trim()) throw new Error(`找不到角色檔 ${roleFile}`);
      const w = await hc(["wait", name, "--timeout", "8"]);
      const sent = await hc(["send", name, `${prompt.trim()}\n\n---\n## 本次任務\n${task}`]);
      if (sent.code !== 0) {
        throw new Error(`hc send 失敗: ${sent.stderr?.trim() || sent.stdout?.trim() || sent.code} (wait=${w.code})`);
      }
      // Long pastes are collapsed ("[Pasted text +N lines]") and the trailing Enter is
      // swallowed by the paste, so press Enter again to submit.
      await pollUntil(cx, () => null, 10, 100);
      await hc(["keys", name, "enter"]);
    } catch (err) {
      const msg = `${role} 角色提示失敗: ${String(err)}`;
      this.layoutStatus = msg;
      notify?.({ title: "Issue Panel", body: msg, level: "error" });
      cx?.notify?.();
    }
    });
    return found || (addr ? { address: addr, name } : null);
  }

  async ensureTeamAndConnect(cx, tp) {
    if (!tp || !this.cwd) return;
    const targetCwd = this.cwd;
    const wsTerms = this.workspaceTerminals();
    const teamId = this.currentTeamId(wsTerms);
    let teamMembers = this.currentTeamMembers(wsTerms);

    await this.ensureAiTeamExcluded(targetCwd);

    let leadTerm = this.findRoleTerminal(["lead"], teamMembers);
    const byRole = {};
    for (const role of ["inv", "dev", "qa", "rel"]) {
      byRole[role] = this.findRoleTerminal([role], teamMembers);
    }

    let createdCount = 0;

    if (!leadTerm) {
      this.layoutStatus = `正在建立 Team ${teamId} · 啟動 lead…`;
      cx?.notify?.();
      leadTerm = await this.spawnTeamAgent(cx, {
        role: "lead",
        teamId,
        cwd: targetCwd,
        // A terminal with no parent has no pane in Herdr, so `terminal.show` can't place it.
        // Hang the lead under the left pane's shell (sub-agent), like inv/dev hang under lead.
        parentAddr: (panes?.() ?? []).find((p) => p.pane === tp.left)?.terminal || null,
        quietParent: true,
      });
      if (leadTerm) createdCount += 1;
    }

    const parentAddr = leadTerm?.address || null;
    const pending = [];
    for (const role of ["inv", "dev", "qa", "rel"]) {
      if (byRole[role]) continue;
      pending.push(
        this.spawnTeamAgent(cx, {
          role,
          teamId,
          cwd: targetCwd,
          parentAddr,
        }).then((t) => {
          if (t) {
            byRole[role] = t;
            createdCount += 1;
          }
        })
      );
    }

    if (pending.length > 0) {
      this.layoutStatus = `正在建立 Team ${teamId} · 啟動 inv / dev / qa / rel…`;
      cx?.notify?.();
      await Promise.all(pending);
    }

    const stage = this.data?.current?.stage ?? 0;
    const rtTerm = stage === 5 ? byRole.rel || byRole.inv : byRole.inv || byRole.rel;
    const rbTerm = stage === 3 ? byRole.qa || byRole.dev : byRole.dev || byRole.qa;
    this._autoKey = this.stageKey();

    let connected = 0;
    if (leadTerm?.address) {
      run("terminal.show", { terminal: leadTerm.address, pane: tp.left });
      connected += 1;
    }
    if (rtTerm?.address) {
      run("terminal.show", { terminal: rtTerm.address, pane: tp.rightTop });
      connected += 1;
    }
    if (rbTerm?.address) {
      run("terminal.show", { terminal: rbTerm.address, pane: tp.rightBottom });
      connected += 1;
    }
    if (tp.left) {
      run("pane.focus", { pane: tp.left });
    }

    this.layoutStatus =
      createdCount > 0
        ? `已建立 Team ${teamId} 並連接 ${connected} 個 AI Agent`
        : connected > 0
          ? `已連接 Team ${teamId} (${connected} 個 AI Agent)`
          : "3 格就緒（無法啟動 Agent）";
    cx?.notify?.();
  }

  connectThreePanes(cx) {
    const tp = this.activeThreePanes();
    if (!tp) return;
    cx.spawn(async (cx) => {
      try {
        await this.ensureTeamAndConnect(cx, tp);
      } catch (err) {
        this.layoutStatus = `連接 Team 失敗: ${String(err)}`;
        cx?.notify?.();
      }
    });
  }

  openOrConnectSlot(paneId, roleCandidates, cx) {
    if (!paneId || !this.cwd) return;
    const wsTerms = this.workspaceTerminals();
    const teamId = this.currentTeamId(wsTerms);
    const teamMembers = this.currentTeamMembers(wsTerms);
    const hit = this.findRoleTerminal(roleCandidates, teamMembers);
    if (hit) {
      run("terminal.show", { terminal: hit.address, pane: paneId });
      this.layoutStatus = `已連接 ${hit.name || hit.template || roleCandidates[0]}`;
      cx?.notify?.();
      return;
    }
    const role = roleCandidates[0];
    const leadTerm = this.findRoleTerminal(["lead"], teamMembers);
    this.layoutStatus = `正在啟動 ${role}…`;
    cx?.notify?.();
    cx.spawn(async (cx) => {
      try {
        const spawned = await this.spawnTeamAgent(cx, {
          role,
          teamId,
          cwd: this.cwd,
          parentAddr: role === "lead" ? null : leadTerm?.address || null,
        });
        if (spawned?.address) {
          run("terminal.show", { terminal: spawned.address, pane: paneId });
          this.layoutStatus = `已啟動並連接 ${spawned.name || role}`;
        }
      } catch (err) {
        this.layoutStatus = `啟動 ${role} 失敗: ${String(err)}`;
      } finally {
        cx?.notify?.();
      }
    });
  }

  startRole(role, cx) {
    if (!this.cwd || this._starting?.has(role)) return;
    this._starting = this._starting ?? new Set();
    this._starting.add(role);
    const members = this.currentTeamMembers();
    const leadTerm = this.findRoleTerminal(["lead"], members);
    const tp = this.activeThreePanes();
    this.layoutStatus = `正在啟動 ${role}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const spawned = await this.spawnTeamAgent(cx, {
          role,
          teamId: this.currentTeamId(),
          cwd: this.cwd,
          parentAddr: role === "lead" ? null : leadTerm?.address || null,
        });
        const slot = ROLE_SLOT[role] ? tp?.[ROLE_SLOT[role]] : role === "lead" ? tp?.left : null;
        const stageRole = STAGE_PRIMARY_ROLE[this.data?.current?.stage];
        if (spawned?.address && slot && (role === "lead" || role === stageRole)) {
          run("terminal.show", { terminal: spawned.address, pane: slot });
        }
        this.layoutStatus = `已啟動 ${role}`;
      } catch (err) {
        this.layoutStatus = `啟動 ${role} 失敗: ${String(err)}`;
      } finally {
        this._starting.delete(role);
        cx?.notify?.();
      }
    });
  }

  buildThreePanes(cx) {
    if (this.buildingLayout || !this.cwd) return;
    this.buildingLayout = true;
    this.layoutStatus = "建置 3 格視窗中 (1/3)…";
    cx.notify();

    const targetCwd = this.cwd;
    const cur = this.data?.current;
    const tabName = cur ? `Issue #${cur.id}` : "AI Team";

    cx.spawn(async (cx) => {
      try {
        const beforeTabs = new Set(spaces().flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
        const beforePanes = new Set(panes().map((p) => p.pane));

        run("tab.new", { folder: targetCwd, name: tabName });

        const step1 = await pollUntil(cx, () => {
          const allTabs = spaces().flatMap((s) => s.tabs ?? []);
          const newTab = allTabs.find((t) => !beforeTabs.has(t.id));
          const allPanes = panes();
          if (newTab) {
            const p = allPanes.find((x) => x.tab === newTab.id);
            if (p) return { tabId: newTab.id, paneId: p.pane };
          }
          const fallback = allPanes.find((x) => !beforePanes.has(x.pane));
          return fallback ? { tabId: fallback.tab, paneId: fallback.pane } : null;
        }, 30, 100);

        if (!step1) {
          this.layoutStatus = "建立新分頁逾時";
          return;
        }

        const { tabId, paneId: leftPaneId } = step1;
        this.layoutStatus = "建置 3 格視窗中 (2/3)…";
        cx.notify();

        const knownAfter1 = new Set(panes().map((p) => p.pane));
        run("pane.split", { direction: "right", pane: leftPaneId });

        const rightTopPane = await pollUntil(cx, () => {
          const allPanes = panes();
          return (
            allPanes.find((p) => !knownAfter1.has(p.pane) && (!tabId || p.tab === tabId)) ||
            allPanes.find((p) => !knownAfter1.has(p.pane)) ||
            null
          );
        }, 30, 100);

        if (!rightTopPane) {
          this.layoutStatus = "建立右上格位逾時";
          return;
        }

        const rightTopPaneId = rightTopPane.pane;
        this.layoutStatus = "建置 3 格視窗中 (3/3)…";
        cx.notify();

        const knownAfter2 = new Set(panes().map((p) => p.pane));
        run("pane.split", { direction: "down", pane: rightTopPaneId });

        const rightBottomPane = await pollUntil(cx, () => {
          const allPanes = panes();
          return (
            allPanes.find((p) => !knownAfter2.has(p.pane) && (!tabId || p.tab === tabId)) ||
            allPanes.find((p) => !knownAfter2.has(p.pane)) ||
            null
          );
        }, 30, 100);

        if (!rightBottomPane) {
          this.layoutStatus = "建立右下格位逾時";
          return;
        }

        this.threePanes = {
          tabId,
          left: leftPaneId,
          rightTop: rightTopPaneId,
          rightBottom: rightBottomPane.pane,
        };
        await this.ensureTeamAndConnect(cx, this.threePanes);
      } catch (err) {
        this.layoutStatus = `建置失敗: ${String(err)}`;
      } finally {
        this.buildingLayout = false;
        cx.notify();
      }
    });
  }

  renderTeamWorkflow(cur, t, roleState) {
    const primary = STAGE_PRIMARY_ROLE[cur.stage];
    const mismatch = cur.status !== "DONE" && primary && roleState(primary).status === "none";
    const docByName = new Map((cur.docs ?? []).map((d) => [d.name, d]));
    const stages = cur.stages?.length ? cur.stages : STAGES.map((s) => ({ num: s.num, roles: [], doc: null }));
    const warn = (text, fg, bg, border) =>
      div().px(8).py(4).rounded(5).bg(bg).border(1).border_color(border).text_size(10.5).font_medium().text_color(fg).child(text);
    return v_flex()
      .gap(4)
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(div().text_size(10.5).font_semibold().text_color(t.muted).child("Team 工作流程"))
          .child(div().text_size(10).text_color(t.dim).child(`目前階段：${cur.stage_text || cur.stage_label}`))
      )
      .when(cur.waiting_review, (w) => w.child(warn("等待你審核", "#f59e0b", "#f59e0b22", "#f59e0b66")))
      .when(mismatch, (w) =>
        w.child(warn(`階段${cur.stage}但 ${primary} 未啟動`, "#f59e0b", "#f59e0b22", "#f59e0b66"))
      )
      .children(
        stages.map((s) => {
          const done = cur.stage > s.num || (cur.status === "DONE" && cur.stage >= s.num);
          const active = cur.stage === s.num && cur.status !== "DONE";
          const hot = cur.circuit_breaker ? "#ef4444" : t.accent;
          const doc = s.doc ? docByName.get(s.doc) : null;
          return h_flex()
            .gap(6)
            .px(6)
            .py(3)
            .rounded(4)
            .items_center()
            .bg(done ? "#10b98122" : active ? hot + "22" : t.chrome)
            .border(1)
            .border_color(done ? "#10b98155" : active ? hot + "66" : t.border)
            .child(
              div()
                .w(70)
                .flex_none()
                .truncate()
                .text_size(10)
                .font_medium()
                .text_color(done ? "#10b981" : active ? hot : t.dim)
                .child(`${done ? "✓ " : ""}${s.num}.${s.name}`)
            )
            .child(
              h_flex()
                .gap(6)
                .flex_none()
                .children(
                  (s.roles ?? []).map((role) =>
                    h_flex()
                      .gap(3)
                      .items_center()
                      .child(div().size(6).rounded(3).bg(roleState(role).term ? agentDotColor(roleState(role).status, t) : t.chrome).border(1).border_color(t.dim))
                      .child(div().text_size(10).text_color(t.muted).child(role))
                  )
                )
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(9.5)
                .text_color(t.dim)
                .text_right()
                .child(s.doc ? (doc?.exists ? `${s.doc} · ${doc.line_count}行` : `${s.doc} · 無`) : "–")
            );
        })
      )
      .when(this.activeThreePanes(), (w) =>
        w.child(div().text_size(9.5).text_color(t.dim).child("版面比例未套用（herdr-app 無 pane 比例指令）"))
      );
  }

  async gitOut(args) {
    const r = await exec("git", args, { cwd: this.cwd, timeout: 30000 });
    return { code: r.code, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
  }

  loadPushInfo(cx) {
    const cur = this.data?.current;
    if (!cur || cur.status !== "DONE" || !this.cwd) return;
    const key = `${this.cwd}:${cur.id}`;
    if (this._pushKey === key) return;
    this._pushKey = key;
    this.pushInfo = null;
    this.pushResult = null;
    cx.spawn(async (cx) => {
      try {
        const branch = await this.gitOut(["rev-parse", "--abbrev-ref", "HEAD"]);
        if (branch.code !== 0) return;
        const remote = await this.gitOut(["remote", "get-url", "origin"]);
        const base = await this.gitOut(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
        const status = await this.gitOut(["status", "--short", "--", ".", ":(exclude).ai_team"]);
        let tool = null;
        for (const name of ["glab", "gh"]) {
          try {
            const v = await exec(name, ["--version"], { timeout: 5000 });
            if (v.code === 0) {
              tool = name;
              break;
            }
          } catch {
            // not installed
          }
        }
        this.pushInfo = {
          branch: branch.out,
          remote: remote.code === 0 ? remote.out : "",
          base: base.code === 0 ? base.out.replace(/^origin\//, "") : "main",
          changes: status.out ? status.out.split(/\r?\n/) : [],
          tool,
        };
      } catch {
        this.pushInfo = null;
      } finally {
        cx.notify();
      }
    });
  }

  confirmPush(cx) {
    const cur = this.data?.current;
    const info = this.pushInfo;
    if (!cur || !info || this.pushBusy) return;
    this.pushBusy = true;
    this.pushResult = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const fail = (step, r) => {
        throw new Error(`${step} 失敗: ${r.err || r.out || r.code}`);
      };
      try {
        let branch = info.branch;
        if (branch === "main" || branch === "master" || branch === "HEAD") {
          const slug = String(cur.title || "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 30);
          branch = `issue-${cur.id}${slug ? `-${slug}` : ""}`;
          const r = await this.gitOut(["checkout", "-b", branch]);
          if (r.code !== 0) fail("建立分支", r);
        }
        const add = await this.gitOut(["add", "-A", "--", ".", ":(exclude).ai_team"]);
        if (add.code !== 0) fail("git add", add);
        const staged = await this.gitOut(["diff", "--cached", "--quiet"]);
        if (staged.code === 1) {
          const c = await this.gitOut(["commit", "-m", `Issue ${cur.id}: ${cur.title}`]);
          if (c.code !== 0) fail("git commit", c);
        }
        const push = await this.gitOut(["push", "-u", "origin", branch]);
        if (push.code !== 0) fail("git push", push);
        let msg = `已推送 ${branch}`;
        if (info.tool) {
          const mrArgs =
            info.tool === "glab"
              ? ["mr", "create", "--fill", "--yes", "--source-branch", branch, "--target-branch", info.base]
              : ["pr", "create", "--fill", "--head", branch, "--base", info.base];
          const mr = await exec(info.tool, mrArgs, { cwd: this.cwd, timeout: 60000 });
          if (mr.code !== 0) fail(`${info.tool} 開 MR`, { err: mr.stderr?.trim(), out: mr.stdout?.trim(), code: mr.code });
          msg += `，MR：${(mr.stdout || "").trim().split(/\r?\n/).pop()}`;
        } else {
          msg += "（未偵測到 glab/gh，請手動開 MR）";
        }
        this.pushResult = { ok: true, text: msg };
        notify?.({ title: "Issue Panel", body: msg, level: "success" });
      } catch (err) {
        this.pushResult = { ok: false, text: String(err.message || err) };
      } finally {
        this.pushBusy = false;
        cx.notify();
      }
    });
  }

  renderPushCard(cur, t) {
    const info = this.pushInfo;
    if (cur.status !== "DONE" || !info) return div();
    const res = this.pushResult;
    return v_flex()
      .p(9)
      .gap(5)
      .rounded(7)
      .bg(t.surface)
      .border(1)
      .border_color("#10b98155")
      .child(div().font_semibold().text_size(11.5).child("確認推送 MR"))
      .child(div().text_size(10).text_color(t.muted).child(`分支：${info.branch} → base：${info.base}`))
      .child(div().text_size(10).text_color(t.muted).truncate().child(`remote：${info.remote || "（無 origin）"}`))
      .child(div().text_size(10).text_color(t.muted).child(`MR 工具：${info.tool || "未偵測到 glab/gh"}`))
      .child(
        div()
          .text_size(9.5)
          .text_color(t.dim)
          .child(
            info.changes.length
              ? `變更 ${info.changes.length} 個檔案（不含 .ai_team）：${info.changes.slice(0, 5).join("；")}${info.changes.length > 5 ? "…" : ""}`
              : "無待提交變更（只推送現有 commit）"
          )
      )
      .when(Boolean(res), (w) =>
        w.child(div().text_size(10).text_color(res.ok ? "#10b981" : "#ef4444").child(res.text))
      )
      .child(
        div()
          .id("issue-confirm-push")
          .px(8)
          .py(4)
          .rounded(5)
          .bg(this.pushBusy ? t.chrome : t.accent + "22")
          .border(1)
          .border_color(t.accent + "66")
          .text_center()
          .text_size(10.5)
          .font_semibold()
          .text_color(t.accent)
          .cursor_pointer()
          .when(!this.pushBusy, (b) => b.on_click((_e, cx) => this.confirmPush(cx)))
          .child(this.pushBusy ? "推送中…" : "確認推送")
      );
  }

  renderDetail(t, cx) {
    const p = props() ?? {};
    const docs = this.docsList ?? [];
    const blocks = parseMarkdownBlocks(this.docContent);

    return v_flex()
      .id("issue-detail-dialog")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          closeOverlay(p.overlay);
        }
      })
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .bg(t.popover)
      .border(1)
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12)
      // Header
      .child(
        h_flex()
          .h(46)
          .flex_none()
          .px(16)
          .justify_between()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .flex_1()
              .min_w(0)
              .child(svg("mods/issue-panel/icons/issue.svg").size(16).flex_none().text_color(t.accent))
              .child(
                div()
                  .font_semibold()
                  .text_size(14)
                  .truncate()
                  .child(`Issue ${this.selectedIssueId || ""} · ${this.docName}`)
              )
              .when(Boolean(this.issueTitle), (el) =>
                el.child(div().text_size(11.5).text_color(t.muted).truncate().child(this.issueTitle))
              )
          )
          .child(
            h_flex()
              .gap(6)
              .flex_none()
              .items_center()
              .child(
                div()
                  .id("issue-dlg-copy-path")
                  .px(8)
                  .py(3)
                  .rounded(4)
                  .bg(this.copiedKind === "path" ? "#10b98122" : t.surface)
                  .border(1)
                  .border_color(this.copiedKind === "path" ? "#10b98155" : t.border)
                  .text_size(11)
                  .text_color(this.copiedKind === "path" ? "#10b981" : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.copyText("path", this.docPath, cx))
                  .child(this.copiedKind === "path" ? "已複製路徑 ✓" : "複製路徑")
              )
              .child(
                div()
                  .id("issue-dlg-copy-content")
                  .px(8)
                  .py(3)
                  .rounded(4)
                  .bg(this.copiedKind === "content" ? "#10b98122" : t.surface)
                  .border(1)
                  .border_color(this.copiedKind === "content" ? "#10b98155" : t.border)
                  .text_size(11)
                  .text_color(this.copiedKind === "content" ? "#10b981" : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.copyText("content", this.docContent, cx))
                  .child(this.copiedKind === "content" ? "已複製內容 ✓" : "複製內容")
              )
              .child(
                div()
                  .id("issue-dlg-close")
                  .px(8)
                  .py(3)
                  .rounded(4)
                  .text_size(12)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    closeOverlay(p.overlay);
                  })
                  .child("Esc ✕")
              )
          )
      )
      // Body: Left doc list + Right markdown preview
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .w(210)
              .flex_none()
              .h_full()
              .border_r(1)
              .border_color(t.border)
              .bg(t.chrome)
              .p(10)
              .gap(5)
              .child(div().text_size(10.5).font_semibold().text_color(t.dim).px(4).pb(2).child("交接文件"))
              .children(
                docs.map((d) => {
                  const active = d.name === this.docName;
                  return v_flex()
                    .id(`dlg-doc-${d.name}`)
                    .px(8)
                    .py(6)
                    .gap(2)
                    .rounded(6)
                    .bg(active ? t.accent + "22" : t.surface)
                    .border(1)
                    .border_color(active ? t.accent + "66" : t.border)
                    .when(d.exists, (el) =>
                      el
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => this.loadDoc(d.name, cx))
                    )
                    .child(
                      h_flex()
                        .justify_between()
                        .items_center()
                        .gap(4)
                        .child(
                          div()
                            .text_size(11.5)
                            .font_medium()
                            .truncate()
                            .text_color(d.exists ? (active ? t.accent : t.foreground) : t.dim)
                            .child(d.name)
                        )
                        .when(!d.exists, (el) =>
                          el.child(div().text_size(9.5).text_color(t.dim).child("待產出"))
                        )
                    )
                    .child(
                      div()
                        .text_size(10)
                        .text_color(d.exists ? t.muted : t.dim)
                        .child(d.exists ? `${d.label} · ${d.line_count} 行` : d.label)
                    );
                })
              )
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .h_full()
              .relative()
              .bg(t.background)
              .child(
                v_flex()
                  .id("issue-doc-scroll")
                  .absolute()
                  .inset_0()
                  .overflow_y_scroll()
                  .p(20)
                  .gap(8)
                  .when(this.docLoading, (el) =>
                    el.child(div().text_color(t.dim).text_size(12).child("讀取文件中…"))
                  )
                  .when(!this.docLoading && Boolean(this.docError), (el) =>
                    el.child(
                      div()
                        .p(12)
                        .rounded(6)
                        .bg("#ef444422")
                        .border(1)
                        .border_color("#ef444455")
                        .text_color("#ef4444")
                        .child(`讀取失敗: ${this.docError}`)
                    )
                  )
                  .when(!this.docLoading && !this.docError && blocks.length === 0, (el) =>
                    el.child(div().text_color(t.dim).child("文件內容為空"))
                  )
                  .when(!this.docLoading && !this.docError && blocks.length > 0, (el) =>
                    el.children(
                      blocks.map((b) => {
                        if (b.type === "hr") {
                          return div().h(1).w_full().bg(t.border).my(4);
                        }
                        if (b.type === "heading") {
                          const size = b.level === 1 ? 18 : b.level === 2 ? 15 : b.level === 3 ? 13.5 : 12.5;
                          return div()
                            .text_size(size)
                            .font_bold()
                            .text_color(b.level <= 2 ? t.foreground : t.accent)
                            .pt(b.level === 1 ? 2 : 6)
                            .child(b.text);
                        }
                        if (b.type === "code") {
                          return v_flex()
                            .p(10)
                            .gap(4)
                            .rounded(6)
                            .bg(t.chrome)
                            .border(1)
                            .border_color(t.border)
                            .when(Boolean(b.lang), (c) =>
                              c.child(div().text_size(10).text_color(t.dim).child(b.lang))
                            )
                            .child(div().text_size(11.5).text_color(t.foreground).child(b.text));
                        }
                        if (b.type === "quote") {
                          return div()
                            .pl(10)
                            .py(4)
                            .border_l(2)
                            .border_color(t.accent)
                            .bg(t.surface)
                            .rounded(4)
                            .text_size(12)
                            .text_color(t.muted)
                            .child(b.text);
                        }
                        if (b.type === "list") {
                          return h_flex()
                            .pl(b.indent)
                            .gap(6)
                            .items_start()
                            .child(div().flex_none().text_size(12).text_color(t.accent).child(b.bullet))
                            .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(b.text));
                        }
                        return div().text_size(12.5).text_color(t.foreground).child(b.text);
                      })
                    )
                  )
              )
              .child(Scrollbar.vertical("issue-doc-scroll").absolute().inset_0())
          )
      )
      // Footer
      .child(
        h_flex()
          .h(26)
          .flex_none()
          .px(14)
          .justify_between()
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .bg(t.chrome)
          .text_size(10.5)
          .text_color(t.dim)
          .child(div().truncate().child(this.docPath || ""))
          .child(div().flex_none().child(`${this.docLineCount} 行 · 更新於 ${this.docUpdatedAt || "–"}`))
      );
  }

  render() {
    const t = theme();
    if (this.isDetail) {
      return this.renderDetail(t, this._cx);
    }

    const data = this.data;
    const issues = data?.issues ?? [];
    const cur = data?.current ?? null;
    const st = statusStyle(cur?.status, t);
    const activeAgents = this.workspaceAgents();
    const wsTerms = this.workspaceTerminals();
    const paneList = panes?.() ?? [];
    const paneById = new Map(paneList.map((p) => [p.pane, p]));
    const termByAddr = new Map(wsTerms.map((term) => [term.address, term]));
    const tp = this.activeThreePanes();
    const teams = groupWorkspaceTeams(wsTerms, this.selectedIssueId);
    const crewTerms = teams.flatMap((tm) => tm.members);
    const hiddenCrewCount = crewTerms.filter((term) => !term.pane || !paneById.has(term.pane)).length;
    const currentTeamMembers = this.currentTeamMembers(wsTerms);
    const agentByAddr = new Map((agents?.() ?? []).map((a) => [a.address, a]));
    const roleState = (role) => {
      const term = this.findRoleTerminal([role], currentTeamMembers);
      if (!term) return { term: null, status: "none" };
      return { term, status: agentByAddr.get(term.address)?.status || "idle" };
    };
    const teamAddrs = new Set(currentTeamMembers.map((m) => m.address));
    const otherAgents = activeAgents.filter((a) => !teamAddrs.has(a.address));

    const slotInfo = (paneId, label, roles) => {
      const p = paneId ? paneById.get(paneId) : null;
      const boundTerm = p?.terminal ? termByAddr.get(p.terminal) : null;
      const candidate = this.findRoleTerminal(roles, currentTeamMembers);
      return { paneId, label, roles, boundTerm, candidate };
    };
    const threeSlots = tp
      ? [
          slotInfo(tp.left, "左主控 (lead)", ["lead"]),
          slotInfo(tp.rightTop, "右上 (inv/rel)", ["inv", "rel"]),
          slotInfo(tp.rightBottom, "右下 (dev/qa)", ["dev", "qa"]),
        ]
      : [];

    return v_flex()
      .size_full()
      .min_w(0)
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12)
      // Header Bar
      .child(
        h_flex()
          .h(40)
          .flex_none()
          .px(10)
          .justify_between()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_1()
              .min_w(0)
              .child(svg(this.isTeam ? "mods/issue-panel/icons/team.svg" : "mods/issue-panel/icons/issue.svg").size(15).flex_none().text_color(t.accent))
              .child(div().font_semibold().text_size(13).flex_none().child(this.isTeam ? "TEAM" : "Issue"))
              .child(
                div()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(t.surface)
                  .border(1)
                  .border_color(t.border)
                  .text_size(10)
                  .text_color(t.muted)
                  .truncate()
                  .child(projectName(this.cwd))
              )
          )
          .child(
            h_flex()
              .gap(4)
              .flex_none()
              .items_center()
              .when(Boolean(this.lastSyncAt), (el) =>
                el.child(div().text_size(9.5).text_color(t.dim).child(this.lastSyncAt))
              )
              .when(this.isTeam, (el) => el.child(
                div()
                  .id("btn-issue-refresh")
                  .size(24)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .text_color(this.loading ? t.accent : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("重新掃描 .ai_team")
                  .on_click((_e, cx) => {
                    this.loadWorkspace(cx);
                  })
                  .child(svg("mods/cursor-usage/icons/refresh.svg").size(13))
              ))
              .child(
                div()
                  .id("btn-issue-close")
                  .size(24)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("隱藏面板")
                  .on_click(() => run("layout.hide", { id: "panel" }))
                  .child(div().text_size(12).child("✕"))
              )
          )
      )
      // Issue Switcher Bar (when multiple issues exist)
      .when(this.isTeam && issues.length > 0, (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(6)
            .gap(5)
            .flex_wrap()
            .border_b(1)
            .border_color(t.border)
            .bg(t.chrome)
            .children(
              issues.map((item) => {
                const selected = item.id === cur?.id;
                const warn = item.circuit_breaker;
                return div()
                  .id(`issue-tab-${item.id}`)
                  .px(7)
                  .py(2)
                  .rounded(4)
                  .bg(selected ? t.accent + "22" : t.surface)
                  .border(1)
                  .border_color(warn ? "#ef444488" : selected ? t.accent + "66" : t.border)
                  .text_size(10.5)
                  .font_medium()
                  .text_color(warn ? "#ef4444" : selected ? t.accent : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    if (this.selectedIssueId === item.id) return;
                    this.selectedIssueId = item.id;
                    setShared("issue-panel.selected", item.id);
                    this.loadWorkspace(cx);
                  })
                  .child(`#${item.id}${warn ? " !" : ""}`);
              })
            )
        )
      )
      // Main Scrollable Body
      .child(
        div()
          .flex_1()
          .min_h(120)
          .relative()
          .child(
            v_flex()
              .id("issue-panel-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .p(10)
              .gap(8)
              .when(Boolean(this.error), (el) =>
                el.child(
                  div()
                    .p(10)
                    .rounded(6)
                    .bg("#ef444422")
                    .border(1)
                    .border_color("#ef444455")
                    .text_size(11)
                    .text_color("#ef4444")
                    .child(`讀取失敗: ${this.error}`)
                )
              )
              .when(!this.error && !this.cwd, (el) =>
                el.child(
                  div()
                    .p(16)
                    .text_center()
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child("請先聚焦或開啟一個工作區")
                )
              )
              .when(this.isTeam && !this.error && Boolean(this.cwd) && !cur, (el) =>
                el.child(
                  v_flex()
                    .p(14)
                    .gap(4)
                    .rounded(7)
                    .bg(t.surface)
                    .border(1)
                    .border_color(t.border)
                    .child(div().font_medium().text_size(12).child("無進行中的 Issue"))
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(data?.has_ai_team ? ".ai_team/ 內尚無 issue_* 目錄" : "此工作區尚未建立 .ai_team/ 目錄")
                    )
                )
              )
              .when(!this.isTeam, (el) => el.child(renderTedSection(this)))
              // 3-Pane Workspace Builder & Agent Slot Connector
              .when(this.isTeam && Boolean(this.cwd), (el) =>
                el.child(
                  v_flex()
                    .p(9)
                    .gap(6)
                    .rounded(7)
                    .bg(t.surface)
                    .border(1)
                    .border_color(t.border)
                    .child(
                      h_flex()
                        .justify_between()
                        .items_center()
                        .gap(6)
                        .child(div().font_semibold().text_size(11.5).child("3-Pane 開發工作區"))
                        .child(
                          h_flex()
                            .gap(4)
                            .items_center()
                            .when(Boolean(tp), (b) =>
                              b.child(
                                div()
                                  .id("btn-3pane-connect")
                                  .px(7)
                                  .py(2)
                                  .rounded(4)
                                  .bg(t.chrome)
                                  .border(1)
                                  .border_color(t.border)
                                  .text_size(10)
                                  .text_color(t.foreground)
                                  .cursor_pointer()
                                  .hover((s) => s.bg(t.hover))
                                  .on_click((_e, cx) => this.connectThreePanes(cx))
                                  .child("自動連接")
                              )
                            )
                            .child(
                              div()
                                .id("btn-3pane-build")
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
                                .hover((s) => s.bg(t.accent + "33"))
                                .on_click((_e, cx) => this.buildThreePanes(cx))
                                .child(this.buildingLayout ? "建置中…" : tp ? "重建 3 格" : "建立 3 格視窗")
                            )
                        )
                    )
                    .child(
                      h_flex()
                        .gap(4)
                        .items_center()
                        .child(div().text_size(10).text_color(t.muted).child("預設 Agent"))
                        .children(
                          AGENT_CHOICES.map((a) => {
                            const on = defaultAgentId() === a.id;
                            return div()
                              .id(`default-agent-${a.id}`)
                              .px(7)
                              .py(2)
                              .rounded(4)
                              .border(1)
                              .border_color(on ? t.accent : t.border)
                              .bg(on ? t.accent + "22" : t.chrome)
                              .text_size(10)
                              .text_color(on ? t.accent : t.foreground)
                              .cursor_pointer()
                              .hover((s) => s.bg(on ? t.accent + "33" : t.hover))
                              .on_click(() => setShared(AGENT_SHARED_KEY, a.id))
                              .child(a.label);
                          })
                        )
                    )
                    .when(Boolean(this.layoutStatus), (s) =>
                      s.child(div().text_size(10).text_color(t.muted).child(this.layoutStatus))
                    )
                    .when(!tp, (s) =>
                      s.child(
                        div()
                          .text_size(10)
                          .text_color(t.dim)
                          .child("配置：左 lead 主控、右上 inv/rel、右下 dev/qa")
                      )
                    )
                    .when(Boolean(tp), (s) =>
                      s.children(
                        threeSlots.map((slot, idx) => {
                          const bt = slot.boundTerm;
                          const name = bt
                            ? bt.name || bt.template || bt.title || bt.program?.name || bt.address
                            : "未連接";
                          const stateTxt = bt ? bt.status || bt.state || "live" : slot.candidate ? `可連接 ${slot.candidate.name || slot.candidate.template || slot.candidate.address}` : "待啟動";
                          return h_flex()
                            .id(`slot-3pane-${idx}`)
                            .px(7)
                            .py(4)
                            .gap(6)
                            .rounded(5)
                            .bg(t.chrome)
                            .border(1)
                            .border_color(bt ? t.accent + "44" : t.border)
                            .items_center()
                            .justify_between()
                            .child(
                              v_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(1)
                                .child(div().text_size(10).text_color(t.dim).child(slot.label))
                                .child(
                                  div()
                                    .text_size(10.5)
                                    .font_medium()
                                    .truncate()
                                    .text_color(bt ? t.foreground : t.muted)
                                    .child(`${name} · ${stateTxt}`)
                                )
                            )
                            .child(
                              h_flex()
                                .gap(4)
                                .flex_none()
                                .child(
                                  div()
                                    .id(`slot-focus-${idx}`)
                                    .px(6)
                                    .py(2)
                                    .rounded(4)
                                    .bg(t.surface)
                                    .border(1)
                                    .border_color(t.border)
                                    .text_size(9.5)
                                    .text_color(t.foreground)
                                    .cursor_pointer()
                                    .hover((h) => h.bg(t.hover))
                                    .on_click(() => run("pane.focus", { pane: slot.paneId }))
                                    .child("聚焦")
                                )
                                .when(!bt, (b) =>
                                  b.child(
                                    div()
                                      .id(`slot-bind-${idx}`)
                                      .px(6)
                                      .py(2)
                                      .rounded(4)
                                      .bg(t.accent + "22")
                                      .border(1)
                                      .border_color(t.accent + "55")
                                      .text_size(9.5)
                                      .text_color(t.accent)
                                      .cursor_pointer()
                                      .hover((h) => h.bg(t.accent + "33"))
                                      .on_click((_e, cx) => this.openOrConnectSlot(slot.paneId, slot.roles, cx))
                                      .child(slot.candidate ? "連接" : "開啟")
                                  )
                                )
                            );
                        })
                      )
                    )
                )
              )
              // Team / Agents Live Status (TEAM page only)
              .when(this.isTeam, (el) =>
                el
                  .child(
                    v_flex()
                      .p(9)
                      .gap(6)
                      .rounded(7)
                      .bg(t.surface)
                      .border(1)
                      .border_color(t.border)
                      .child(
                        h_flex()
                          .justify_between()
                          .items_center()
                          .child(div().font_semibold().text_size(11.5).child("組員即時狀態"))
                          .child(div().text_size(10).text_color(t.dim).child(`${activeAgents.length} 運作中`))
                      )
                      .children(
                        ["lead", "inv", "dev", "qa", "rel"].map((role) => {
                          const rs = roleState(role);
                          const started = Boolean(rs.term);
                          return h_flex()
                            .id(`issue-role-${role}`)
                            .px(7)
                            .py(4)
                            .gap(6)
                            .rounded(5)
                            .bg(t.chrome)
                            .border(1)
                            .border_color(t.border)
                            .items_center()
                            .justify_between()
                            .when(started, (r) =>
                              r
                                .cursor_pointer()
                                .hover((x) => x.bg(t.hover))
                                .on_click(() => run("pane.focus", { terminal: rs.term.address }))
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(div().size(6).rounded(3).flex_none().bg(started ? agentDotColor(rs.status, t) : t.chrome).border(1).border_color(t.dim))
                                .child(div().text_size(11).text_color(t.foreground).child(role))
                            )
                            .child(
                              started
                                ? div().flex_none().text_size(10).text_color(t.dim).child(ROLE_AGENT_STATE[rs.status] || rs.status)
                                : div()
                                    .id(`issue-role-start-${role}`)
                                    .flex_none()
                                    .px(6)
                                    .py(1)
                                    .rounded(4)
                                    .border(1)
                                    .border_color(t.accent + "66")
                                    .text_size(10)
                                    .text_color(t.accent)
                                    .cursor_pointer()
                                    .hover((x) => x.bg(t.hover))
                                    .on_click((_e, cx) => this.startRole(role, cx))
                                    .child("未啟動 · 啟動")
                            );
                        })
                      )
                      .children(
                        otherAgents.map((a, idx) => {
                          const p = a.pane ? paneById.get(a.pane) : null;
                          const label = a.title || p?.title || a.program?.name || a.address;
                          const stName = a.status || "idle";
                          return h_flex()
                            .id(`issue-agent-${idx}`)
                            .px(7)
                            .py(4)
                            .gap(6)
                            .rounded(5)
                            .bg(t.chrome)
                            .border(1)
                            .border_color(t.border)
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .hover((s) => s.bg(t.hover))
                            .on_click(() => {
                              if (a.pane) run("pane.focus", { pane: a.pane });
                              else if (a.tab) run("tab.select", { id: a.tab });
                              else if (a.address) run("pane.focus", { terminal: a.address });
                            })
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .flex_1()
                                .min_w(0)
                                .child(div().size(6).rounded(3).flex_none().bg(agentDotColor(stName, t)))
                                .child(div().text_size(11).truncate().text_color(t.foreground).child(label))
                            )
                            .child(div().flex_none().text_size(10).text_color(t.dim).child(stName));
                        })
                      )
                  )
              )
              // Team Crew (TEAM page only: team agents, grouped by team and collapsible)
              .when(this.isTeam && Boolean(this.cwd), (el) =>
                el.child(
                  v_flex()
                    .p(9)
                    .gap(6)
                    .rounded(7)
                    .bg(t.surface)
                    .border(1)
                    .border_color(t.border)
                    .child(
                      h_flex()
                        .justify_between()
                        .items_center()
                        .child(div().font_semibold().text_size(11.5).child("Team Crew"))
                        .child(
                          div()
                            .text_size(10)
                            .text_color(hiddenCrewCount > 0 ? t.accent : t.dim)
                            .child(`${crewTerms.length} 執行中${hiddenCrewCount > 0 ? ` (${hiddenCrewCount} 背景)` : ""}`)
                        )
                    )
                    .when(teams.length === 0, (s) =>
                      s.child(div().text_size(10.5).text_color(t.dim).child("目前工作區無執行中的 Team Crew"))
                    )
                    .children(
                      teams.map((team, tIdx) => {
                        const isCollapsed = this.collapsedTeams.has(team.id);
                        const teamHidden = team.members.filter((m) => !m.pane || !paneById.has(m.pane)).length;
                        return v_flex()
                          .id(`team-group-${tIdx}`)
                          .gap(5)
                          .child(
                            h_flex()
                              .id(`team-hdr-${tIdx}`)
                              .px(7)
                              .py(4)
                              .rounded(5)
                              .bg(t.chrome)
                              .border(1)
                              .border_color(team.isCurrent ? t.accent + "44" : t.border)
                              .justify_between()
                              .items_center()
                              .cursor_pointer()
                              .hover((h) => h.bg(t.hover))
                              .on_click((_e, cx) => {
                                if (this.collapsedTeams.has(team.id)) {
                                  this.collapsedTeams.delete(team.id);
                                } else {
                                  this.collapsedTeams.add(team.id);
                                }
                                cx.notify();
                              })
                              .child(
                                h_flex()
                                  .gap(5)
                                  .items_center()
                                  .min_w(0)
                                  .flex_1()
                                  .child(div().text_size(10).text_color(t.muted).child(isCollapsed ? "▸" : "▾"))
                                  .child(div().text_size(10.5).font_semibold().truncate().text_color(t.foreground).child(team.label))
                                  .when(team.isCurrent, (b) =>
                                    b.child(
                                      div()
                                        .px(4)
                                        .py(1)
                                        .rounded(3)
                                        .bg(t.accent + "22")
                                        .text_size(9)
                                        .text_color(t.accent)
                                        .child("目前")
                                    )
                                  )
                              )
                              .child(
                                div()
                                  .flex_none()
                                  .text_size(9.5)
                                  .text_color(teamHidden > 0 ? t.accent : t.dim)
                                  .child(`${team.members.length} 人${teamHidden > 0 ? ` · ${teamHidden} 背景` : ""}`)
                              )
                          )
                          .when(!isCollapsed, (listEl) =>
                            listEl.children(
                              team.members.map((term, idx) => {
                                const hasPane = Boolean(term.pane && paneById.has(term.pane));
                                const role = matchTerminalRole(term);
                                const label = term.name || term.template || term.title || term.program?.name || term.address;
                                const targetPane = this.targetPaneForRole(role);
                                return v_flex()
                                  .id(`ws-term-${tIdx}-${idx}`)
                                  .px(7)
                                  .py(5)
                                  .gap(4)
                                  .rounded(5)
                                  .bg(t.chrome)
                                  .border(1)
                                  .border_color(!hasPane ? t.accent + "44" : t.border)
                                  .child(
                                    h_flex()
                                      .justify_between()
                                      .items_center()
                                      .gap(6)
                                      .child(
                                        h_flex()
                                          .gap(5)
                                          .items_center()
                                          .flex_1()
                                          .min_w(0)
                                          .child(div().size(6).rounded(3).flex_none().bg(agentDotColor(term.status, t)))
                                          .child(div().text_size(10.5).font_medium().truncate().text_color(t.foreground).child(label))
                                          .when(Boolean(role), (r) =>
                                            r.child(
                                              div()
                                                .px(4)
                                                .py(1)
                                                .rounded(3)
                                                .bg(t.surface)
                                                .border(1)
                                                .border_color(t.border)
                                                .text_size(9)
                                                .text_color(t.muted)
                                                .child(role)
                                            )
                                          )
                                      )
                                      .child(
                                        div()
                                          .flex_none()
                                          .px(5)
                                          .py(1)
                                          .rounded(3)
                                          .bg(hasPane ? t.surface : t.accent + "22")
                                          .text_size(9)
                                          .text_color(hasPane ? t.dim : t.accent)
                                          .child(hasPane ? (term.status || "pane") : "背景 hc")
                                      )
                                  )
                                  .child(
                                    h_flex()
                                      .gap(4)
                                      .flex_wrap()
                                      .when(hasPane, (b) =>
                                        b.child(
                                          div()
                                            .id(`term-focus-${tIdx}-${idx}`)
                                            .px(6)
                                            .py(2)
                                            .rounded(4)
                                            .bg(t.surface)
                                            .border(1)
                                            .border_color(t.border)
                                            .text_size(9.5)
                                            .text_color(t.foreground)
                                            .cursor_pointer()
                                            .hover((h) => h.bg(t.hover))
                                            .on_click(() => {
                                              if (term.pane) run("pane.focus", { pane: term.pane });
                                              else run("agent.focus", { terminal: term.address });
                                            })
                                            .child("Focus")
                                        )
                                      )
                                      .when(!hasPane, (b) =>
                                        b
                                          .child(
                                            div()
                                              .id(`term-peek-${tIdx}-${idx}`)
                                              .px(6)
                                              .py(2)
                                              .rounded(4)
                                              .bg(t.surface)
                                              .border(1)
                                              .border_color(t.border)
                                              .text_size(9.5)
                                              .text_color(t.foreground)
                                              .cursor_pointer()
                                              .hover((h) => h.bg(t.hover))
                                              .on_click(() => run("terminal.peek", { terminal: term.address }))
                                              .child("Peek")
                                          )
                                          .child(
                                            div()
                                              .id(`term-tab-${tIdx}-${idx}`)
                                              .px(6)
                                              .py(2)
                                              .rounded(4)
                                              .bg(t.surface)
                                              .border(1)
                                              .border_color(t.border)
                                              .text_size(9.5)
                                              .text_color(t.foreground)
                                              .cursor_pointer()
                                              .hover((h) => h.bg(t.hover))
                                              .on_click(() => run("terminal.keep", { terminal: term.address, place: "tab" }))
                                              .child("Tab")
                                          )
                                          .when(Boolean(targetPane), (pBtn) =>
                                            pBtn.child(
                                              div()
                                                .id(`term-pane-${tIdx}-${idx}`)
                                                .px(6)
                                                .py(2)
                                                .rounded(4)
                                                .bg(t.accent + "22")
                                                .border(1)
                                                .border_color(t.accent + "55")
                                                .text_size(9.5)
                                                .text_color(t.accent)
                                                .cursor_pointer()
                                                .hover((h) => h.bg(t.accent + "33"))
                                                .on_click(() => run("terminal.show", { terminal: term.address, pane: targetPane }))
                                                .child("Pane")
                                            )
                                          )
                                      )
                                  );
                              })
                            )
                          );
                      })
                    )
                )
              )
              // Status Overview Card
              .when(this.isTeam && Boolean(cur), (el) =>
                el
                  .child(
                    v_flex()
                      .p(10)
                      .gap(8)
                      .rounded(7)
                      .bg(t.surface)
                      .border(1)
                      .border_color(cur.circuit_breaker ? "#ef444466" : t.border)
                      // Title + Status badge
                      .child(
                        h_flex()
                          .justify_between()
                          .items_start()
                          .gap(6)
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .font_semibold()
                              .text_size(12.5)
                              .text_color(t.foreground)
                              .child(cur.title)
                          )
                          .child(
                            div()
                              .flex_none()
                              .px(6)
                              .py(2)
                              .rounded(4)
                              .bg(st.bg)
                              .border(1)
                              .border_color(st.border)
                              .text_size(9.5)
                              .font_semibold()
                              .text_color(st.fg)
                              .child(st.label)
                          )
                      )
                      // Circuit Breaker Warning
                      .when(cur.circuit_breaker, (w) =>
                        w.child(
                          div()
                            .px(8)
                            .py(5)
                            .rounded(5)
                            .bg("#ef444422")
                            .border(1)
                            .border_color("#ef444466")
                            .text_size(10.5)
                            .font_medium()
                            .text_color("#ef4444")
                            .child(
                              `⚠ 熔斷：${(cur.breaker_source ?? []).map((k) => BREAKER_LABEL[k] || k).join("、") || "重試上限"}` +
                              (cur.retry_max >= 3 ? ` (${cur.retry_max}/3)` : "")
                            )
                        )
                      )
                      // Team workflow (stage x role x doc)
                      .child(this.renderTeamWorkflow(cur, t, roleState))
                      // Retry Counters
                      .child(
                        h_flex()
                          .gap(6)
                          .pt(2)
                          .children([
                            { label: "inv", val: cur.retries?.inv ?? 0 },
                            { label: "dev/qa", val: cur.retries?.dev_qa ?? 0 },
                            { label: "review", val: cur.retries?.review ?? 0 },
                          ].map((r) => {
                            const hot = r.val > 0;
                            const crit = r.val >= 3;
                            return h_flex()
                              .flex_1()
                              .px(6)
                              .py(3)
                              .rounded(4)
                              .justify_between()
                              .items_center()
                              .bg(crit ? "#ef444422" : hot ? "#f59e0b22" : t.chrome)
                              .border(1)
                              .border_color(crit ? "#ef444466" : hot ? "#f59e0b55" : t.border)
                              .child(div().text_size(10).text_color(t.muted).child(r.label))
                              .child(
                                div()
                                  .text_size(10.5)
                                  .font_semibold()
                                  .text_color(crit ? "#ef4444" : hot ? "#f59e0b" : t.foreground)
                                  .child(String(r.val))
                              );
                          }))
                      )
                  )
                  .child(this.renderPushCard(cur, t))
                  // Handoff Documents List
                  .child(
                    v_flex()
                      .p(9)
                      .gap(5)
                      .rounded(7)
                      .bg(t.surface)
                      .border(1)
                      .border_color(t.border)
                      .child(div().font_semibold().text_size(11.5).child("交接文件"))
                      .children(
                        (cur.docs ?? []).map((d) =>
                          h_flex()
                            .id(`issue-doc-${d.name}`)
                            .px(7)
                            .py(5)
                            .gap(6)
                            .rounded(5)
                            .bg(t.chrome)
                            .border(1)
                            .border_color(t.border)
                            .items_center()
                            .justify_between()
                            .when(d.exists, (btn) =>
                              btn
                                .cursor_pointer()
                                .hover((s) => s.bg(t.hover).border_color(t.accent + "55"))
                                .tooltip("點擊開啟大畫面預覽")
                                .on_click(() => this.openDetailDialog(d.name))
                            )
                            .child(
                              v_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(1)
                                .child(
                                  div()
                                    .text_size(11)
                                    .font_medium()
                                    .truncate()
                                    .text_color(d.exists ? t.foreground : t.dim)
                                    .child(d.name)
                                )
                                .child(
                                  div()
                                    .text_size(9.5)
                                    .truncate()
                                    .text_color(d.exists ? t.muted : t.dim)
                                    .child(d.label)
                                )
                            )
                            .child(
                              d.exists
                                ? v_flex()
                                    .flex_none()
                                    .items_end()
                                    .gap(1)
                                    .child(div().text_size(9.5).text_color(t.accent).child(`${d.line_count} 行`))
                                    .child(div().text_size(9).text_color(t.dim).child(shortTime(d.updated_at)))
                                : div().flex_none().text_size(9.5).text_color(t.dim).child("待產出")
                            )
                        )
                      )
                  )
                  // Stage Logs
                  .when((cur.logs?.length ?? 0) > 0, (el) =>
                    el.child(
                      v_flex()
                        .p(9)
                        .gap(4)
                        .rounded(7)
                        .bg(t.surface)
                        .border(1)
                        .border_color(t.border)
                        .child(div().font_semibold().text_size(11.5).child("階段紀錄"))
                        .children(
                          cur.logs.map((log) =>
                            v_flex()
                              .p(6)
                              .gap(2)
                              .rounded(4)
                              .bg(t.chrome)
                              .child(div().text_size(9.5).font_semibold().text_color(t.accent).child(log.stage))
                              .child(div().text_size(10.5).text_color(t.muted).child(log.text))
                          )
                        )
                    )
                  )
              )
          )
          .child(Scrollbar.vertical("issue-panel-scroll").absolute().inset_0())
      );
  }
}

