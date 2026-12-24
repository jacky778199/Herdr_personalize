// Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// A viewed done agent stays in Done until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, machines, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, nextCommand } from "herdr";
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
  { id: "project", label: "By project folder", icon: "folder" },
];
// Project view is the default for this layout; the sort menu still switches it.
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[2];

// A space named "openbmc/bmc-ssh" is project "openbmc" at "bmc-ssh". No slash: null,
// and the project comes from spaces-plus (repo name, else folder).
function splitName(name) {
  const i = (name ?? "").indexOf("/");
  if (i <= 0 || i === name.length - 1) return null;
  return { project: name.slice(0, i).trim(), where: name.slice(i + 1).trim() };
}
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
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
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Project groups the user opened or closed themselves; the rest follow attention.
    this.touched = new Set();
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

  sortMenu(t) {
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
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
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
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const byProject = sort.id === "project";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed, this.coreByTerminal)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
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

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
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
      const folder = splitName(a.space_name)?.where || folderName(cwd) || projects[a.space]?.label || a.space_name || "";
      const meta = folder ? `${machine} \u00b7 ${folder}` : machine;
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
          // The row moves away from under the pointer, and no hover-out comes.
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
            .when(this.hovered === a.address, (el) => el.child(pin))
            .when(this.hovered !== a.address && Boolean(when), (el) =>
              el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))),
            )
            .child(this.status(t, a, true)),
        );
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    // Project view reads the map spaces-plus publishes (repo name, else folder).
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    if (byProject) {
      const order = [];
      const bucket = new Map();
      for (const a of rest) {
        const sn = splitName(a.space_name);
        const p = projects[a.space];
        const key = sn ? `name:${sn.project}` : p?.key || a.space || "other";
        const id = `pj-${key}`;
        let g = bucket.get(id);
        if (!g) {
          g = { id, label: sn?.project || p?.label || a.space_name || "Other", status: null, members: [], attention: false };
          bucket.set(id, g);
          order.push(id);
        }
        if (a.status === "blocked" || a.status === "done") g.attention = true;
        g.members.push(a);
      }
      for (const id of order) groups.push(bucket.get(id));
    } else {
      for (const a of rest) {
        const r = rankOf(a) || RANK.idle;
        const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
        if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
        else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
      }
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    // Project groups with nothing needing you start closed; a group the user touched keeps its state.
    const foldedGroup = (g) => (this.touched.has(g.id) ? this.folded.has(g.id) : g.attention === false);
    const header = (g) => {
      const open = !foldedGroup(g);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          this.touched.add(g.id);
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(g.offline, (el) => el.child(div().flex_none().text_color(t.blocked).tooltip("Machine unreachable").child("⚠")))
        .when(byPriority || byProject || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(byProject && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
        .when(!byProject && !open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true))))
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim));
    };
    // A project whose machine is unreachable gets a ⚠ on its header.
    const down = new Set(machines().filter((m) => m.name && m.layout === "unavailable").map((m) => m.name));
    const offlineProjects = new Set(host.spaces.filter((s) => s.machine && down.has(s.machine)).map((s) => splitName(s.name)?.project).filter(Boolean));
    for (const g of groups) g.offline = offlineProjects.has(g.label);
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(foldedGroup(g) ? [] : g.members.flatMap(withKids))]);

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
            .child(h_flex().gap(10).items_center()
              .child(div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-project", kind: "popup", width: 220, height: 176, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)))),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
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
