// Agents in grouped, priority, or project views; parents take their most urgent sub-agent's place.
// A viewed done agent stays in Done until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, nextCommand, machines, hc, notify } from "herdr";
import {
  publishScreenShared,
} from "./detect.js";
import {
  detectCursorFromTitle,
  isCursorAgentTitle,
} from "./rules-cursor.js";
import { startCoreSync } from "./core-sync.js";
import { statusWord } from "./status-word.js";
import { agentArgv, isAgentTerminal } from "./agent-terminal.js";
function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

const AGENT_LAUNCH = /\bcursor-agent\b|\bagent(?:\.exe)?\b|\.local\/bin\/agent\b|claude(?:-code)?\b|codex\b|\bgemini\b|aider\b|\bpi\b|agent-sdk/i;

// Programs such as cursor-agent often run inside pwsh and don't emit OSC 7501 yet.
function tabIndexFrom(spaceList) {
  const map = new Map();
  for (const sp of spaceList) {
    for (const tab of sp.tabs ?? []) {
      const loc = {
        space: sp.id,
        space_name: sp.name,
        tab_index: tab.index,
        tab_name: tab.name,
        tab_id: tab.id,
      };
      map.set(tab.id, loc);
      const slash = tab.id.indexOf("/");
      if (slash > 0) map.set(tab.id.slice(slash + 1), loc);
    }
  }
  return map;
}

function canonicalFrom(spaceList, tabId, terminalAddress) {
  if (!tabId) return tabId;
  for (const sp of spaceList) {
    if (sp.tabs?.some((tab) => tab.id === tabId)) return tabId;
  }
  const machine = terminalAddress?.includes("/") ? terminalAddress.split("/")[0] : null;
  if (!machine) return tabId;
  const qualified = `${machine}/${tabId}`;
  for (const sp of spaceList) {
    if (sp.tabs?.some((tab) => tab.id === qualified)) return qualified;
  }
  return tabId;
}

function unreportedAgents(listed, host) {
  const have = new Set(listed.map((a) => a.address));
  const spaceList = host.spaces;
  const tabs = tabIndexFrom(spaceList);
  const known = host.screen;
  const live = new Map(host.terminals.filter((t) => t.state === "live").map((t) => [t.address, t]));
  const extras = [];

  const push = (term, pane, tabKey, loc) => {
    if (!term || have.has(term.address)) return;
    const tabId = canonicalFrom(spaceList, tabKey ?? loc?.tab_id, term.address);
    have.add(term.address);
    extras.push({
      address: term.address,
      pane: pane?.pane ?? null,
      space: loc.space,
      space_name: loc.space_name,
      tab: tabId,
      tab_index: loc.tab_index,
      tab_name: loc.tab_name,
      status: statusWord(term) ?? "idle",
      app: pane?.app ?? term.report ?? null,
      program: pane?.program ?? { key: "agent", name: "Agent", agent: true },
      title: pane?.title || term.title || "",
      seq: term.turn ?? 0,
      pinned: term.labels?.["herdr.pinned"] === "1",
      focused: Boolean(pane?.focused),
    });
  };

  for (const p of host.panes) {
    if (!p.terminal || have.has(p.terminal)) continue;
    const term = live.get(p.terminal);
    if (!term || p.status != null) continue;
    if (!p.program?.agent && !AGENT_LAUNCH.test(agentArgv(term)) && !isAgentTerminal(term)
      && !known[p.terminal]) continue;
    const loc = tabs.get(p.tab) ?? tabs.get(canonicalFrom(spaceList, p.tab, p.terminal));
    if (!loc) continue;
    push(term, p, p.tab, loc);
  }

  for (const term of live.values()) {
    if (have.has(term.address)) continue;
    if (!isAgentTerminal(term) && !AGENT_LAUNCH.test(agentArgv(term)) && !known[term.address]) continue;
    const tabId = canonicalFrom(spaceList, term.labels?.["herdr.tab"], term.address);
    if (!tabId) continue;
    const pane = host.panes.find((p) => p.terminal === term.address);
    if (pane?.status != null) continue;
    const loc = tabs.get(tabId) ?? tabs.get(term.labels?.["herdr.tab"]);
    if (!loc) continue;
    push(term, pane, tabId, loc);
  }
  return extras;
}

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed, coreByTerminal) => {
  const s = listed.get(k.address) ?? coreByTerminal[k.address] ?? statusWord(k) ?? (typeof k.status === "string" ? k.status : k.status?.state);
  return s === "error" ? "blocked" : s === "done" ? "idle" : s ?? "idle";
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "project", label: "By project", icon: "layers" },
];

// A project is the terminal's `project` label (hc label t3 project=bmc-fw), else the automatic one
// (see autoProject), else its space's name.
const projectOf = (a, labels) => labels.get(a.address)?.project || labels.get(a.address)?.auto || a.space_name || "Unsorted";

// "Builder/Dev" is project "Builder" (the part before the slash); no slash: null.
function splitName(name) {
  const i = (name ?? "").indexOf("/");
  if (i <= 0 || i === name.length - 1) return null;
  return name.slice(0, i).trim() || null;
}

// The automatic project, used when no label is set: the space name's prefix, else the repo or
// folder name spaces-plus publishes for the space, else the space's name.
function autoProject(a, spaceProjects) {
  return splitName(a.space_name) || spaceProjects[a.space]?.label || a.space_name || null;
}
// The machine an agent runs on: its address prefix (`vps/t7`), else this computer.
const machineOf = (a) => (a.address.includes("/") ? a.address.split("/")[0] : "local");

// Live agent terminals that have no status in agents(): their rows get status "unknown".
function unreported(all, have) {
  // Cursor Agent runs as node.exe from cursor-agent\...\index.js (or prog "Cursor" on remote machines).
  const agentish = (t) => t.program?.agent
    || t.program?.name === "Cursor"
    || t.labels?.["agent.resume"] !== undefined
    || /^(agent|cursor|claude|codex|gemini|aider|agy|hermes)$/i.test(t.foreground?.name ?? "")
    || /cursor-agent[\\/].*index\.js|\bagent --resume\b/.test((t.foreground?.argv ?? []).join(" "));
  const cands = all.filter((t) => t.state === "live" && !t.parent && !have.has(t.address) && agentish(t));
  if (!cands.length) return [];
  const byTerminal = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const byTab = new Map(spaces().flatMap((s) => s.tabs.map((tb) => [tb.id, { space: s, tab: tb }])));
  return cands.flatMap((t) => {
    const p = byTerminal.get(t.address);
    const hit = p && byTab.get(p.tab);
    if (!hit) return [];
    return [{
      address: t.address,
      pane: p.pane,
      space: hit.space.id,
      space_name: hit.space.name,
      tab: p.tab,
      tab_name: hit.tab.name,
      status: "unknown",
      app: null,
      program: p.program,
      title: p.title ?? "",
      pane_name: p.name ?? null,
      seq: 0,
      pinned: Boolean(t.labels?.["herdr.pinned"]),
      focused: Boolean(p.focused),
    }];
  });
}

function combinedAgents(allTerminals) {
  const base = agents();
  const have = new Set(base.map((a) => a.address));
  return [...base, ...unreported(allTerminals, have)];
}

// Each agent's labels, with the project of a tab's labeled agent passed to its unlabeled siblings
// (so one label on a tab's agent groups the whole tab, and new agents in it inherit).
function projectState(list, all) {
  const labels = new Map(all.map((t) => [t.address, t.labels ?? {}]));
  const tabProject = new Map();
  for (const a of list) {
    const p = labels.get(a.address)?.project;
    if (p) tabProject.set(a.tab, p);
  }
  for (const a of list) {
    if (labels.get(a.address)?.project || !tabProject.has(a.tab)) continue;
    labels.set(a.address, { ...labels.get(a.address), project: tabProject.get(a.tab) });
  }
  const spaceProjects = shared("spaces.projects") ?? {};
  for (const a of list) {
    if (labels.get(a.address)?.project) continue;
    labels.set(a.address, { ...labels.get(a.address), auto: autoProject(a, spaceProjects) });
  }
  return labels;
}

function loadSavedProjects() {
  try {
    const arr = (shared("agents.saved_projects") ?? []);
    return Array.isArray(arr) ? [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

function saveProjectName(name) {
  const cleanName = (name ?? "").trim();
  if (!cleanName) return;
  const list = loadSavedProjects();
  if (!list.includes(cleanName)) {
    list.push(cleanName);
    setShared("agents.saved_projects", list);
  }
}

function removeSavedProject(name) {
  const list = loadSavedProjects().filter((p) => p !== name);
  setShared("agents.saved_projects", list);
}

function setProjectLabels(addresses, name) {
  if (name) saveProjectName(name);
  for (const addr of addresses) {
    hc(["label", addr, `project=${name}`]).catch((e) => notify({ title: "Could not set project", body: String(e), level: "error" }));
  }
}

// The "project" dialog: a name, the projects already in use, and Save / Remove. It writes the label
// on each address with `hc label`; an empty name removes it.
function openProjectMenu({ addresses, current, title: menuTitle, hint }) {
  const all = terminals();
  const list = combinedAgents(all);
  const labels = projectState(list, all);
  const projects = [...new Set([...list.map((a) => projectOf(a, labels)), ...loadSavedProjects()])].sort((a, b) => a.localeCompare(b));
  openOverlay({
    mod: "agents-screen",
    kind: "dialog",
    width: 340,
    height: 360,
    props: { projectMenu: { addresses, current, title: menuTitle, hint, projects } },
  });
}

const PROJECT_ICONS = [
  "folder",
  "terminal",
  "git-branch",
  "server",
  "monitor",
  "layers",
  "files",
  "file-text",
  "git-compare",
  "clock",
  "circle-check",
  "settings",
];

const PROJECT_COLORS = [
  { id: "accent", label: "Accent" },
  { id: "foreground", label: "White" },
  { id: "working", label: "Blue" },
  { id: "done", label: "Green" },
  { id: "blocked", label: "Red" },
  { id: "muted", label: "Muted" },
];

function loadProjectIcons() {
  try {
    const obj = (shared("agents.project_icons") ?? {});
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function getProjectIcon(name) {
  const entry = loadProjectIcons()[name];
  if (typeof entry === "string") return { icon: entry, color: "accent" };
  return {
    icon: entry?.icon || "folder",
    color: entry?.color || "accent",
  };
}

function setProjectIcon(name, iconName, colorId) {
  const map = loadProjectIcons();
  const prev = getProjectIcon(name);
  map[name] = {
    icon: iconName ?? prev.icon,
    color: colorId ?? prev.color,
  };
  setShared("agents.project_icons", map);
}

function openIconPicker(projectName) {
  openOverlay({
    mod: "agents-screen",
    kind: "dialog",
    width: 340,
    height: 300,
    props: { iconPicker: { project: projectName } },
  });
}

function openManageProjects(tab = "projects") {
  openOverlay({
    mod: "agents-screen",
    kind: "dialog",
    width: 500,
    height: 540,
    props: { manageProjects: { tab } },
  });
}

function openTabProjectMenu(tabId, fallbackAddresses = []) {
  const all = terminals();
  const list = combinedAgents(all);
  const tabAgents = list.filter((a) => a.tab === tabId);
  const addresses = tabAgents.length
    ? tabAgents.map((a) => a.address)
    : panes().filter((p) => p.tab === tabId && p.terminal).map((p) => p.terminal);
  const finalAddrs = addresses.length ? addresses : fallbackAddresses;
  if (!finalAddrs.length) return notify({ title: "No terminal in tab", body: "Open a terminal or agent in this tab first.", level: "info" });
  const labels = projectState(list, all);
  const current = tabAgents.length
    ? (labels.get(tabAgents[0].address)?.project ?? "")
    : (labels.get(finalAddrs[0])?.project ?? "");
  openProjectMenu({
    addresses: finalAddrs,
    current,
    title: "Set tab project",
    hint: `Applies to ${finalAddrs.length} terminal${finalAddrs.length === 1 ? "" : "s"} in this tab. Empty removes it.`,
  });
}

// The tab of the agent the person is looking at (or the focused tab), moved to a project.
function moveFocusedTab() {
  const foc = focused();
  const shown = foc?.agent;
  const all = terminals();
  const list = combinedAgents(all);
  const f = list.find((a) => a.address === shown) ?? list.find((a) => a.focused);
  const tabId = f?.tab ?? foc?.tab;
  if (!tabId) return notify({ title: "No tab in view", body: "Focus a tab or agent, then set its project.", level: "info" });
  openTabProjectMenu(tabId, f ? [f.address] : []);
}

const button = (t, id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
  .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
  .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
  .hover((s) => s.opacity(0.88)).on_click(action).child(text);
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle", 0: "Other" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function withAlpha(color, alpha) {
  if (typeof color !== "string") return color;
  if (color.length === 7) return color + alpha;
  if (color.length === 9) return color.slice(0, 7) + alpha;
  return color;
}

function folderName(cwd) {
  if (!cwd) return "";
  const cleanPath = String(cwd).replace(/[\\/]+$/, "");
  if (!cleanPath) return "";
  const parts = cleanPath.split(/[\\/]/);
  return parts[parts.length - 1] || cleanPath;
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.projectMenu) {
      this.input = InputState.new({ value: props().projectMenu.current ?? "", placeholder: "Project name..." });
      this.input.set_selected_range({ start: 0, end: (props().projectMenu.current ?? "").length });
      this.input.on("submit", () => this.save(props().projectMenu, this.input.value().trim()));
      this.handle = cx.focus_handle();
      this.input.focus();
      cx.timer.after(150, () => this.input.focus());
      return;
    }
    if (props()?.manageProjects) {
      this.mpTab = props().manageProjects.tab || "projects";
      this.mpTarget = "";
      this.mpNewInput = InputState.new({ value: "", placeholder: "New project name..." });
      this.mpNewInput.on("submit", (_e, cx) => this.createProject(cx));
      this.mpTargetInput = InputState.new({ value: "", placeholder: "Type or pick target project..." });
      this.mpTargetInput.on("change", (_e, cx) => {
        this.mpTarget = this.mpTargetInput.value().trim();
        cx.notify();
      });
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    if (props()?.iconPicker) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    if (props()?.sortMenu) return;

    this.folded = new Set();
    // Project groups the person opened or closed themselves; the rest follow attention.
    this.touched = new Set();
    this.filterOpen = false;
    this.filterQuery = "";
    this.statusFilter = "all";
    this.filterInput = InputState.new({ value: "", placeholder: "Filter name, project, machine..." });
    this.filterInput.on("change", (_e, cx) => {
      this.filterQuery = this.filterInput.value().trim().toLowerCase();
      cx.notify();
    });

    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    this.screenByTerminal = shared("screen-status.by-terminal") ?? {};
    this.screenWorkingSince = {};
    this.knownAgents = new Set(Object.keys(shared("screen-status.by-terminal") ?? {}));
    cx.timer.every(30000, (cx) => cx.notify());
    this.hostRev = 0;
    startCoreSync(cx, {
      onScreenRefresh: () => this.syncStatus(cx),
    });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "safe-copy" || cmd === "copy") {
          run("terminal.copy");
        }
      }
    });
    this.syncStatus(cx);
    cx.timer.after(1000, (cx) => {
      cx.timer.every(2000, (cx) => this.syncStatus(cx));
    });
  }

  queueScreenRead(_addr, cx) {
    this.syncStatus(cx);
  }

  syncStatus(cx) {
    const live = new Map(terminals().filter((t) => t.state === "live").map((t) => [t.address, t]));
    const prev = { ...this.screenByTerminal };
    const next = {};
    let changed = false;

    const paneTitles = new Map();
    for (const p of panes()) {
      if (p.terminal && p.title) paneTitles.set(p.terminal, p.title);
    }

    for (const [addr, term] of live.entries()) {
      const title = paneTitles.get(addr) || term.title || "";
      const isAgent = isAgentTerminal(term) || isCursorAgentTitle(title) || this.knownAgents.has(addr);
      if (!isAgent) continue;

      this.knownAgents.add(addr);

      // Detect status from title in memory (0ms)
      let st = detectCursorFromTitle(title);
      if (!st) {
        // If recognized agent but title has no active indicator, it is idle
        st = "idle";
      }

      next[addr] = st;
      if (prev[addr] !== st) {
        changed = true;
      }

      const was = prev[addr];
      if (st === "working") {
        if (was !== "working" || !this.screenWorkingSince[addr]) {
          this.screenWorkingSince[addr] = this.screenWorkingSince[addr] || Date.now();
          changed = true;
        }
      } else if (this.screenWorkingSince[addr]) {
        delete this.screenWorkingSince[addr];
        changed = true;
      }
    }

    for (const addr of Object.keys(prev)) {
      if (!next[addr]) {
        delete this.screenWorkingSince[addr];
        changed = true;
      }
    }

    for (const addr of this.knownAgents) {
      if (!live.has(addr)) {
        this.knownAgents.delete(addr);
      }
    }

    if (changed || JSON.stringify(next) !== JSON.stringify(this.screenByTerminal)) {
      this.screenByTerminal = next;
      publishScreenShared(next, this.screenWorkingSince);
      this.hostRev = (this.hostRev || 0) + 1;
      cx?.notify();
    }
  }

  // agents(), terminals(), panes() and spaces() copy the whole list. Keep one
  // copy for 2s so a redraw does not take them again. Sort and focus stay live.
  hostLists() {
    const sort = sortOf();
    const focus = focused()?.agent || "";
    const now = Date.now();
    const prev = this._host;
    if (prev && now - prev.at < 2000 && prev.rev === (this.hostRev || 0) && prev.sortId === sort.id && prev.focus === focus) return prev;
    const snap = {
      at: now,
      rev: this.hostRev || 0,
      sortId: sort.id,
      sort,
      focus,
      agents: agents(),
      terminals: terminals(),
      panes: panes(),
      spaces: spaces(),
      core: shared("core-status.by-terminal") ?? {},
      projects: shared("spaces.projects") ?? {},
      screen: shared("screen-status.by-terminal") ?? {},
    };
    this._host = snap;
    return snap;
  }

  /** Status for sub-agents and parents: OSC / core facts beat screen read. */
  mergeListedStatuses(list, all) {
    const map = new Map(list.map((a) => [a.address, a.status]));
    const core = this.coreByTerminal ?? {};
    for (const a of list) {
      if (core[a.address]) map.set(a.address, core[a.address]);
    }
    for (const t of all) {
      if (t.state !== "live" || !t.parent) continue;
      const word = statusWord(t);
      if (!word && !core[t.address]) continue;
      const st = core[t.address] ?? (word === "error" ? "blocked" : word);
      map.set(t.address, st === "done" ? "idle" : st);
    }
    return map;
  }

  applyScreenToList(list, official) {
    const osc = new Set(official.map((a) => a.address));
    const screen = this.screenByTerminal ?? {};
    for (const a of list) {
      if (osc.has(a.address) || !screen[a.address]) continue;
      a.status = screen[a.address];
    }
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
  }

  // Writes the project label on each address; an empty name removes it.
  save(p, name) {
    if (p.current && name && p.current !== name) {
      const icons = loadProjectIcons();
      if (icons[p.current] && !icons[name]) {
        icons[name] = icons[p.current];
        setShared("agents.project_icons", icons);
      }
    }
    setProjectLabels(p.addresses, name);
    closeOverlay(props().overlay);
  }

  iconPickerView(t) {
    const projectName = props().iconPicker.project;
    const current = getProjectIcon(projectName);
    return v_flex()
      .id("icon-picker")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.8)
      .child(h_flex().items_center().justify_between().flex_none()
        .child(h_flex().items_center().gap(8)
          .child(svg(`mods/workspace-chrome/${current.icon}.svg`).size(16).text_color(t[current.color] ?? t.accent))
          .child(div().text_size(14).font_semibold().truncate().child(`Icon for ${projectName}`)))
        .child(div().id("ip-close").size(24).flex().items_center().justify_center().rounded(6).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => closeOverlay(props().overlay))
          .child(svg("mods/workspace-chrome/x.svg").size(13))))
      .child(v_flex().gap(6).flex_none()
        .child(div().text_size(11).text_color(t.dim).child("Icon"))
        .child(h_flex().flex_wrap().gap(6).children(PROJECT_ICONS.map((ic) => {
          const active = current.icon === ic;
          return div()
            .id(`ip-ic-${ic}`)
            .size(34)
            .flex().items_center().justify_center()
            .rounded(8)
            .border_1()
            .border_color(active ? t.accent : t.border)
            .bg(active ? t.selected : t.raised)
            .text_color(active ? (t[current.color] ?? t.accent) : t.muted)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(ic)
            .on_click((_e, cx) => {
              setProjectIcon(projectName, ic, null);
              cx.notify();
            })
            .child(svg(`mods/workspace-chrome/${ic}.svg`).size(16));
        }))))
      .child(v_flex().gap(6).flex_none()
        .child(div().text_size(11).text_color(t.dim).child("Color"))
        .child(h_flex().flex_wrap().gap(6).children(PROJECT_COLORS.map((c) => {
          const active = current.color === c.id;
          const swatch = t[c.id] ?? t.accent;
          return h_flex()
            .id(`ip-col-${c.id}`)
            .h(26)
            .px(8)
            .gap(6)
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(active ? t.accent : t.border)
            .bg(active ? t.selected : t.raised)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              setProjectIcon(projectName, null, c.id);
              cx.notify();
            })
            .child(div().size(10).rounded(5).bg(swatch))
            .child(div().text_size(11.5).text_color(active ? t.foreground : t.muted).child(c.label));
        }))))
      .child(h_flex().flex_1().items_end().justify_end()
        .child(button(t, "ip-done", "Done", true, () => closeOverlay(props().overlay))));
  }

  createProject(cx) {
    const name = this.mpNewInput.value().trim();
    if (!name) return;
    saveProjectName(name);
    this.mpNewInput.set_value("");
    this.mpTarget = name;
    this.mpTargetInput.set_value(name);
    this.mpTab = "assign";
    cx.notify();
  }

  projectMenu(t) {
    const p = props().projectMenu;
    const head = (text) => div().pt(12).pb(6).text_size(11).text_color(t.dim).child(text);
    const pick = (name) => this.save(p, name);
    return v_flex()
      .id("project-menu")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .size_full()
      .min_h(0)
      .p(16)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.8)
      .child(div().text_size(14).font_semibold().child(p.title))
      .child(div().pt(2).text_size(11).text_color(t.dim).child(p.hint))
      .child(head("Project name"))
      .child(Input.new(this.input).h(34).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .when(p.projects.length > 0, (el) => el
        .child(head("Existing projects (click to apply)"))
        .child(h_flex().flex_wrap().gap(6).flex_1().min_h(0).overflow_y_scrollbar().children(p.projects.map((name) => h_flex()
          .id(`pm-p-${name}`)
          .h(26)
          .px(10)
          .rounded(13)
          .items_center()
          .border_1()
          .border_color(name === p.current ? t.accent : t.input)
          .bg(name === p.current ? t.selected : t.raised)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click(() => pick(name))
          .child(name)))))
      .child(h_flex().pt(14).justify_between().flex_none()
        .child(button(t, "pm-clear", "Remove", false, () => pick("")))
        .child(h_flex().gap(8)
          .child(button(t, "pm-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
          .child(button(t, "pm-save", "Save", true, () => pick(this.input.value().trim())))));
  }

  manageProjects(t) {
    const all = terminals();
    const list = combinedAgents(all);
    const projectLabels = projectState(list, all);
    const rawLabels = new Map(all.map((tm) => [tm.address, tm.labels ?? {}]));
    const leads = leadPanes(panes());
    const tabsById = new Map(spaces().flatMap((s) => s.tabs.map((tb) => [tb.id, { space: s, tab: tb }])));

    // Aggregate projects (active + saved custom projects)
    const savedSet = new Set(loadSavedProjects());
    const byProj = new Map();
    for (const sName of savedSet) {
      byProj.set(sName, { name: sName, members: [], explicitCount: 0, pinnedCount: 0, blocked: 0, working: 0, saved: true });
    }
    for (const a of list) {
      const proj = projectOf(a, projectLabels);
      if (!byProj.has(proj)) {
        byProj.set(proj, { name: proj, members: [], explicitCount: 0, pinnedCount: 0, blocked: 0, working: 0, saved: savedSet.has(proj) });
      }
      const g = byProj.get(proj);
      g.members.push(a);
      if (rawLabels.get(a.address)?.project) g.explicitCount += 1;
      if (a.pinned) g.pinnedCount += 1;
      if (a.status === "blocked") g.blocked += 1;
      if (a.status === "working") g.working += 1;
    }
    const projList = [...byProj.values()].sort((x, y) => x.name.localeCompare(y.name));

    // Aggregate tabs with agents (or live terminals) for quick assignment
    const tabMap = new Map();
    for (const a of list) {
      if (!tabMap.has(a.tab)) {
        const hit = tabsById.get(a.tab);
        const tabObj = hit?.tab;
        const label = tabObj ? title(tabObj, leads.get(a.tab)) : (a.title || a.program?.name || a.address);
        tabMap.set(a.tab, {
          tabId: a.tab,
          spaceName: a.space_name || hit?.space?.name || "",
          label,
          machine: machineOf(a),
          project: projectOf(a, projectLabels),
          explicit: Boolean(projectLabels.get(a.address)?.project),
          addresses: [],
          statuses: [],
        });
      }
      const entry = tabMap.get(a.tab);
      entry.addresses.push(a.address);
      entry.statuses.push(a.status);
    }
    const tabList = [...tabMap.values()].sort((x, y) =>
      x.project.localeCompare(y.project) || x.spaceName.localeCompare(y.spaceName) || x.label.localeCompare(y.label));

    const tabPill = (id, label, active) => h_flex()
      .id(id)
      .h(28)
      .px(12)
      .rounded(7)
      .items_center()
      .text_size(12.5)
      .font_medium()
      .cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.mpTab = id === "mp-tab-projects" ? "projects" : "assign"; cx.notify(); })
      .child(label);

    const iconBtn = (id, iconName, tip, onClick, color = t.muted) => div()
      .id(id)
      .size(26)
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(color)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click(onClick)
      .child(svg(`mods/workspace-chrome/${iconName}.svg`).size(13));

    const projectsBody = v_flex()
      .flex_1()
      .min_h(0)
      .gap(8)
      .child(h_flex().gap(6).flex_none().items_center()
        .child(Input.new(this.mpNewInput).flex_1().h(32).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(button(t, "mp-create", "+ Create", true, (_e, cx) => this.createProject(cx))))
      .child(v_flex().flex_1().min_h(0).gap(6).overflow_y_scrollbar()
        .when(projList.length === 0, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child("No projects yet. Create one above.")))
        .children(projList.map((g) => {
          const allPinned = g.members.length > 0 && g.pinnedCount === g.members.length;
          const addrs = g.members.map((a) => a.address);
          const pIcon = getProjectIcon(g.name);
          return h_flex()
            .id(`mp-proj-${g.name}`)
            .px(12)
            .py(8)
            .rounded(8)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .items_center()
            .gap(8)
            .child(div()
              .id(`mp-icon-${g.name}`)
              .size(28)
              .flex().items_center().justify_center()
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .text_color(t[pIcon.color] ?? t.accent)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip("Change project icon")
              .on_click(() => openIconPicker(g.name))
              .child(svg(`mods/workspace-chrome/${pIcon.icon}.svg`).size(14)))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(h_flex().items_center().gap(6)
                .child(div().font_medium().text_color(t.foreground).truncate().child(g.name))
                .when(g.explicitCount > 0 || g.saved, (el) => el.child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10).text_color(t.accent).child("custom")))
                .when(g.blocked > 0, (el) => el.child(div().px(5).py(1).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).child(`${g.blocked} needs you`)))
                .when(g.working > 0, (el) => el.child(div().px(5).py(1).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).child(`${g.working} working`))))
              .child(div().text_size(11).text_color(t.dim).child(`${g.members.length} agent${g.members.length === 1 ? "" : "s"}`)))
            .child(h_flex().gap(2).items_center().flex_none()
              .when(g.members.length > 0, (el) => el.child(iconBtn(`mp-pin-${g.name}`, allPinned ? "pin-off" : "pin", allPinned ? "Unpin all in project" : "Pin all in project", (_e, cx) => {
                for (const a of g.members) run("terminal.pin", { terminal: a.address, pinned: !allPinned });
                cx.notify();
              }, allPinned ? t.accent : t.muted)))
              .child(iconBtn(`mp-assign-${g.name}`, "folder-plus", "Assign tabs to this project", (_e, cx) => {
                this.mpTarget = g.name;
                this.mpTargetInput.set_value(g.name);
                this.mpTab = "assign";
                cx.notify();
              }))
              .when(g.members.length > 0, (el) => el.child(iconBtn(`mp-rename-${g.name}`, "square-pen", "Rename or merge project", () => {
                openProjectMenu({
                  addresses: addrs,
                  current: g.name,
                  title: "Rename or merge project",
                  hint: `Applies to all ${g.members.length} agent${g.members.length === 1 ? "" : "s"} in ${g.name}. Empty removes labels.`,
                });
              })))
              .when(g.explicitCount > 0 || g.saved, (el) => el.child(iconBtn(`mp-clear-${g.name}`, "x", "Remove project", (_e, cx) => {
                removeSavedProject(g.name);
                if (addrs.length) setProjectLabels(addrs, "");
                cx.notify();
              }, t.blocked))));
        })));

    const assignBody = v_flex()
      .flex_1()
      .min_h(0)
      .gap(10)
      .child(v_flex().gap(6).flex_none()
        .child(div().text_size(11).text_color(t.dim).child("1. Choose or type target project, then 2. click tabs below to assign / unassign:"))
        .child(Input.new(this.mpTargetInput).h(32).px(10).rounded(8).border_1().border_color(this.mpTarget ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
        .when(projList.length > 0, (el) => el.child(h_flex().flex_wrap().gap(5).children(projList.map((g) => h_flex()
          .id(`mp-pick-${g.name}`)
          .h(22)
          .px(8)
          .rounded(11)
          .items_center()
          .text_size(11)
          .border_1()
          .border_color(this.mpTarget === g.name ? t.accent : t.input)
          .bg(this.mpTarget === g.name ? t.selected : t.raised)
          .text_color(this.mpTarget === g.name ? t.foreground : t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.mpTarget = g.name;
            this.mpTargetInput.set_value(g.name);
            cx.notify();
          })
          .child(g.name))))))
      .child(v_flex().flex_1().min_h(0).gap(5).overflow_y_scrollbar()
        .when(tabList.length === 0, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child("No tabs with agents found.")))
        .children(tabList.map((tb) => {
          const isMatch = Boolean(this.mpTarget) && tb.explicit && tb.project === this.mpTarget;
          return h_flex()
            .id(`mp-tb-${tb.tabId}`)
            .px(10)
            .py(7)
            .rounded(8)
            .bg(isMatch ? t.selected : t.raised)
            .border_1()
            .border_color(isMatch ? t.accent : t.border)
            .items_center()
            .gap(8)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (!this.mpTarget) {
                openTabProjectMenu(tb.tabId, tb.addresses);
                return;
              }
              setProjectLabels(tb.addresses, isMatch ? "" : this.mpTarget);
              cx.notify();
            })
            .child(div().size(15).rounded(4).border_1().border_color(isMatch ? t.accent : t.input).when(isMatch, (el) => el.bg(t.accent))
              .flex().items_center().justify_center()
              .when(isMatch, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).text_color(t.solid_foreground))))
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(h_flex().gap(5).items_center()
                .child(div().text_color(t.foreground).truncate().child(tb.spaceName || tb.label))
                .when(Boolean(tb.spaceName && tb.label && tb.spaceName !== tb.label), (el) => el.child(div().text_color(t.dim).truncate().child(`\u00b7 ${tb.label}`))))
              .child(div().text_size(10.5).text_color(t.dim).child(`${tb.machine} \u00b7 ${tb.addresses.length} agent${tb.addresses.length === 1 ? "" : "s"}`)))
            .child(div().px(6).py(2).rounded(5).bg(t.background).text_size(10.5).text_color(tb.explicit ? t.accent : t.dim).child(tb.project));
        })));

    return v_flex()
      .id("manage-projects")
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(12)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.8)
      .child(h_flex().items_center().justify_between().flex_none()
        .child(div().text_size(14.5).font_semibold().child("Manage Projects"))
        .child(iconBtn("mp-close", "x", "Close", () => closeOverlay(props().overlay))))
      .child(h_flex().gap(6).p(3).rounded(9).bg(t.background).border_1().border_color(t.border).flex_none()
        .child(tabPill("mp-tab-projects", `Projects (${projList.length})`, this.mpTab === "projects"))
        .child(tabPill("mp-tab-assign", `Assign Tabs (${tabList.length})`, this.mpTab === "assign")))
      .child(this.mpTab === "projects" ? projectsBody : assignBody)
      .child(h_flex().justify_between().items_center().flex_none()
        .child(div().text_size(11).text_color(t.dim).child("Labels persist in herdr-core across restarts."))
        .child(button(t, "mp-done", "Done", true, () => closeOverlay(props().overlay))));
  }

  // The sort options, then project actions.
  sortMenu(t) {
    const item = (id, iconName, label, onClick) => h_flex()
      .id(id)
      .h(31)
      .px(8)
      .gap(9)
      .rounded(7)
      .items_center()
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click(onClick)
      .child(svg(`mods/workspace-chrome/${iconName}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().child(label));

    return v_flex()
      .w_full()
      .bg(t.popover)
      .child(this.sortOptions(t))
      .child(div().mx(8).h(1).bg(t.border))
      .child(v_flex().p(5).text_size(12.8)
        .child(item("sort-move-project", "folder", "Set tab project…", () => {
          closeOverlay(props().overlay);
          moveFocusedTab();
        }))
        .child(item("sort-manage-projects", "settings", "Manage projects…", () => {
          closeOverlay(props().overlay);
          openManageProjects("projects");
        })));
  }

  sortOptions(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .cursor_pointer()
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, _compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed, this.coreByTerminal);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(18)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, true));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return div().size(7).mx(3).flex_none().rounded(4).bg(color);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Unknown (no status reported): a faint ring. Idle: a ring; done: a dot.
    if (a.status === "unknown") return div().size(7).mx(3).flex_none().rounded(4).border(1).border_color(t.dim);
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.projectMenu) return this.projectMenu(t);
    if (props()?.manageProjects) return this.manageProjects(t);
    if (props()?.iconPicker) return this.iconPickerView(t);
    if (props()?.sortMenu) return this.sortMenu(t);
    const host = this.hostLists();
    const collapsed = narrow();
    const sort = host.sort;
    let list = [...host.agents, ...unreportedAgents(host.agents, host)];
    this.applyScreenToList(list, host.agents);
    const all = host.terminals;
    this.coreByTerminal = host.core;
    this.listed = this.mergeListedStatuses(list, all);
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    this.hold(list);
    const fullProjectLabels = projectState(list, all);
    // Machines whose core is down: their agents may be gone.
    const down = new Set(machines().filter((m) => m.name && m.layout === "unavailable").map((m) => m.name));
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));

    // Apply search / status filter when active.
    if (!collapsed && (this.filterQuery || this.statusFilter !== "all")) {
      list = list.filter((a) => {
        if (this.statusFilter !== "all" && a.status !== this.statusFilter) return false;
        if (!this.filterQuery) return true;
        const hay = [
          a.space_name,
          a.tab_name,
          a.title,
          a.program?.name,
          projectOf(a, fullProjectLabels),
          machineOf(a),
        ].filter(Boolean).join(" ").toLowerCase();
        return hay.includes(this.filterQuery);
      });
    }

    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const byProject = sort.id === "project";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed, this.coreByTerminal)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    // By project: project, then machine, then the most urgent first inside each machine.
    if (byProject) list = [...list].sort((x, y) => projectOf(x, fullProjectLabels).localeCompare(projectOf(y, fullProjectLabels)) || machineOf(x).localeCompare(machineOf(y)) || rankOf(y) - rankOf(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed, this.coreByTerminal));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // Read the pane snapshot once: every host read copies the whole list into JS.
    const allPanes = host.panes;
    const leads = leadPanes(allPanes);
    const paneByTerminal = new Map(allPanes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
    const termByAddr = new Map(all.map((term) => [term.address, term]));
    const projects = host.projects;
    const tabs = new Map(host.spaces.flatMap(s => s.tabs ?? []).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const more = detail.get(a.address);
      const machine = a.address.includes("/") ? a.address.split("/")[0] : "local";
      const cwd = paneByTerminal.get(a.address)?.cwd || termByAddr.get(a.address)?.cwd || "";
      const folder = folderName(cwd) || projects[a.space]?.label || a.space_name || "";
      const meta = folder ? `${machine} \u00b7 ${folder}` : machine;
      const explicitProj = fullProjectLabels.get(a.address)?.project;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => (a.pane ? run("pane.focus", { pane: a.pane }) : run("pane.focus", { terminal: a.address })))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const setProjBtn = div()
        .id(`setproj-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Set tab project")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          openTabProjectMenu(a.tab, [a.address]);
        })
        .child(svg("mods/workspace-chrome/folder.svg").size(13));
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          this.hovered = null;
          this.hostRev = (this.hostRev || 0) + 1;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      const primaryTitle = more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return v_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .py(4)
        .flex_none()
        .rounded(8)
        .gap(1)
        .bg(a.focused ? t.selected : withAlpha(t.raised, "55"))
        .border(1)
        .border_color(a.focused ? t.border : withAlpha(t.border, "66"))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => (a.pane ? run("pane.focus", { pane: a.pane }) : run("pane.focus", { terminal: a.address })))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openTabProjectMenu(a.tab, [a.address]);
        })
        .child(
          div()
            .w_full()
            .min_w(0)
            .truncate()
            .text_size(12.5)
            .text_color(idle ? t.muted : t.foreground)
            .child(primaryTitle),
        )
        .child(
          h_flex()
            .w_full()
            .min_w(0)
            .items_center()
            .gap(6)
            .text_size(11)
            .child(div().min_w(0).truncate().text_color(t.dim).child(meta))
            .child(div().flex_1())
            .when(subs.length > 0, (el) => el.child(fold(a, subs)))
            .when(this.hovered === a.address, (el) => el.child(h_flex().gap(2).items_center().child(setProjBtn).child(pin)))
            .when(this.hovered !== a.address && Boolean(when), (el) =>
              el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))),
            )
            .child(this.status(t, a, true)),
        );
    };

    // Groups in list order: spaces, priority sections, or projects.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const project = byProject ? projectOf(a, fullProjectLabels) : null;
      const id = byPriority ? `sec-${r}` : byProject ? `proj-${project}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : byProject ? project : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // Project groups with nothing needing you (blocked or done) start closed; a group the
    // person has opened or closed keeps that state. Other groups fold as they always did.
    for (const g of groups) g.attention = g.members.some((a) => a.status === "blocked" || a.status === "done");
    const foldedGroup = (g) => (byProject && g.id !== "pinned" && !this.touched.has(g.id) ? !g.attention : this.folded.has(g.id));

    // A group's header; it folds the group and shows counts/actions for projects.
    const header = (g) => {
      const open = !foldedGroup(g);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      const isProjectGroup = byProject && g.id !== "pinned";
      const blockedCount = isProjectGroup ? g.members.filter((a) => a.status === "blocked").length : 0;
      const workingCount = isProjectGroup ? g.members.filter((a) => a.status === "working").length : 0;
      const allPinned = isProjectGroup && g.members.length > 0 && g.members.every((a) => a.pinned);
      const pIcon = isProjectGroup ? getProjectIcon(g.label) : null;
      return h_flex()
        .id(g.id)
        .px(8)
        .when(isProjectGroup, (el) => el
          .mt(8)
          .mb(2)
          .h(30)
          .rounded(7)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .text_size(12.5)
          .font_semibold()
          .hover((s) => s.bg(t.hover)))
        .when(!isProjectGroup, (el) => el
          .pt(8)
          .h(30)
          .text_size(11)
          .font_medium()
          .hover((s) => s.text_color(t.foreground)))
        .when(isProjectGroup, (el) => el.on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openProjectMenu({
            addresses: g.members.map((a) => a.address),
            current: g.label,
            title: "Rename project",
            hint: `Applies to all ${g.members.length} agent${g.members.length === 1 ? "" : "s"} in ${g.label}. Empty removes the label.`,
          });
        }))
        .flex_none()
        .gap(6)
        .items_center()
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.touched.add(g.id);
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .when(isProjectGroup && Boolean(pIcon), (el) => el.child(div()
          .id(`icon-${g.id}`)
          .size(20)
          .flex().items_center().justify_center()
          .rounded(5)
          .text_color(t[pIcon.color] ?? t.accent)
          .hover((s) => s.bg(t.selected))
          .tooltip("Change project icon")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            openIconPicker(g.label);
          })
          .child(svg(`mods/workspace-chrome/${pIcon.icon}.svg`).size(13))))
        .child(div().truncate().text_color(t[g.status] ?? (isProjectGroup ? t.foreground : t.dim)).child(g.label))
        .when(byPriority || isProjectGroup || !open, (el) => el.child(div().text_size(11).font_medium().text_color(t.dim).child(String(g.members.length))))
        .when(blockedCount > 0, (el) => el.child(div().px(5).h(16).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child(`${blockedCount}!`)))
        .when(workingCount > 0, (el) => el.child(div().px(5).h(16).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).flex().items_center().child(`${workingCount}\u25d0`)))
        .child(div().flex_1())
        .when(isProjectGroup, (el) => el
          .child(div()
            .id(`pin-grp-${g.id}`)
            .px(3)
            .h(18)
            .flex()
            .items_center()
            .rounded(4)
            .text_color(allPinned ? t.accent : t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected).text_color(t.foreground))
            .tooltip(allPinned ? "Unpin project" : "Pin project")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              for (const a of g.members) run("terminal.pin", { terminal: a.address, pinned: !allPinned });
              cx.notify();
            })
            .child(svg(`mods/workspace-chrome/${allPinned ? "pin-off" : "pin"}.svg`).size(11)))
          .child(div()
            .id(`rename-${g.id}`)
            .px(3)
            .h(18)
            .flex()
            .items_center()
            .rounded(4)
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.selected).text_color(t.foreground))
            .tooltip("Rename or merge project")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              openProjectMenu({
                addresses: g.members.map((a) => a.address),
                current: g.label,
                title: "Rename project",
                hint: `Applies to all ${g.members.length} agent${g.members.length === 1 ? "" : "s"} in ${g.label}. Empty removes the label.`,
              });
            })
            .child(svg("mods/workspace-chrome/square-pen.svg").size(11))))
        .when(!open, (el) => el
          .when(!byPriority && !isProjectGroup && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };

    // In a project, each machine gets a line above its first agent.
    const machineLine = (m) => {
      const mIcon = m === "local" ? "monitor" : "server";
      const line = h_flex().px(8).pt(6).h(22).flex_none().items_center().gap(5).text_size(10.5).text_color(t.dim)
        .child(svg(`mods/workspace-chrome/${mIcon}.svg`).size(10).flex_none())
        .child(div().truncate().child(m));
      if (!down.has(m)) return line;
      return line
        .child(div().flex_1())
        .child(div().text_color(t.blocked).child("offline"))
        .child(div().id(`reconnect-${m}`).ml(4).px(6).h(18).flex().items_center().rounded(5).bg(t.raised).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`Run hc machine login ${m} in a new tab`)
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.new", { name: `reconnect ${m}`, argv: ["hc", "machine", "login", m] }); })
          .child("Reconnect"));
    };

    const members = (g) => g.members.flatMap((a, i) => {
      const machineStarts = byProject && g.id !== "pinned" && (i === 0 || machineOf(g.members[i - 1]) !== machineOf(a));
      return [...(machineStarts ? [machineLine(machineOf(a))] : []), ...withKids(a, i)];
    });
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(foldedGroup(g) ? [] : (byProject ? members(g) : g.members.flatMap(withKids)))]);

    const chip = (id, label) => {
      const active = this.statusFilter === id;
      return div()
        .id(`flt-st-${id}`)
        .h(20)
        .px(7)
        .rounded(5)
        .flex()
        .items_center()
        .text_size(10.5)
        .cursor_pointer()
        .bg(active ? t.selected : t.raised)
        .text_color(active ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.statusFilter = id; cx.notify(); })
        .child(label);
    };

    const filterActive = this.filterOpen || Boolean(this.filterQuery) || this.statusFilter !== "all";

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              h_flex().gap(9).items_center()
                .child(div()
                  .id("ag-filter")
                  .text_color(filterActive ? t.accent : t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.filterOpen = !this.filterOpen;
                    if (this.filterOpen) this.filterInput.focus();
                    cx.notify();
                  })
                  .tooltip("Filter agents")
                  .child(svg("mods/workspace-chrome/search.svg").size(13)))
                .child(div()
                  .id("ag-project")
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click(() => moveFocusedTab())
                  .tooltip("Set focused tab's project")
                  .child(svg("mods/workspace-chrome/folder.svg").size(14)))
                .child(div()
                  .id("ag-manage")
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click(() => openManageProjects("projects"))
                  .tooltip("Manage projects")
                  .child(svg("mods/workspace-chrome/settings.svg").size(13)))
                .child(div()
                  .id("ag-sort")
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click(() => openOverlay({ mod: "agents-screen", kind: "popup", width: 220, height: 225, props: { sortMenu: true } }))
                  .tooltip(`Sort agents: ${sort.label}`)
                  .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14))),
            ),
        ),
      )
      .when(!collapsed && this.filterOpen, (el) =>
        el.child(
          v_flex()
            .px(10)
            .pb(6)
            .gap(5)
            .flex_none()
            .child(h_flex().gap(4).items_center()
              .child(Input.new(this.filterInput).flex_1().h(26).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(11.5).text_color(t.foreground))
              .when(Boolean(this.filterQuery), (e2) => e2.child(div()
                .id("flt-clear")
                .size(22)
                .flex().items_center().justify_center()
                .rounded(5)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.filterInput.set_value("");
                  this.filterQuery = "";
                  cx.notify();
                })
                .child(svg("mods/workspace-chrome/x.svg").size(11)))))
            .child(h_flex().gap(4).items_center()
              .child(chip("all", "All"))
              .child(chip("blocked", "Needs you"))
              .child(chip("working", "Working"))),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).py(6).text_size(12).text_color(t.dim).child(
          (this.filterQuery || this.statusFilter !== "all")
            ? "No agents match the current filter."
            : "No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).when(!collapsed, (el) => el.gap(4)).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
