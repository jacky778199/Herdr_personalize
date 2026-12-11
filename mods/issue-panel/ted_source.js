import { exec, readTextFile, writeTextFile, appHome, machines } from "herdr";

// The TED source is a remote machine. This panel only reads from it and keeps a
// local copy of the dashboard HTML. Nothing here writes into the TED folder.
//
// Only the documented file API is used (readTextFile / writeTextFile). Cache files
// sit directly in the app's data folder, so no directories need to be created.

export const DEFAULT_CONFIG = { machine: "ted-honjayt", root: "", poll_seconds: 40 };

const configPath = () => `${appHome()}/mods/issue-panel/config.json`;
export const cacheHtmlPath = () => `${appHome()}/data/issue-panel-ted-dashboard.html`;
const cacheStatePath = () => `${appHome()}/data/issue-panel-ted-state.json`;

export async function loadConfig() {
  const text = await readTextFile(configPath()).catch(() => null);
  let cfg = {};
  try {
    cfg = text ? JSON.parse(text) : {};
  } catch {
    cfg = {};
  }
  return { cfg: { ...DEFAULT_CONFIG, ...cfg }, text };
}

// Writes only if the file still holds `expectedText` (null = must not exist yet).
export async function saveConfig(cfg, expectedText) {
  await writeTextFile(configPath(), JSON.stringify(cfg, null, 2) + "\n", expectedText ?? null);
}

export function machineNames() {
  return machines()
    .map((m) => m.name)
    .filter((n) => Boolean(n));
}

// Finds orchestrator/orchestrator.py on the machine with a bounded search.
const DETECT_SH =
  'for d in /workspace /home /srv /data /opt; do [ -d "$d" ] && timeout 15 find "$d" -maxdepth 4 -path "*/orchestrator/orchestrator.py" 2>/dev/null; done | head -n 5';

export async function detectRoots(machine) {
  const r = await exec("sh", ["-c", DETECT_SH], { on: machine, timeout: 30000 });
  return (r.stdout || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => p.replace(/\/orchestrator\/orchestrator\.py$/, ""));
}

// Runs the summary script on the source. Returns its JSON (tasks, kpi, fingerprint, html).
export async function fetchState(machine, root) {
  const script = `${root}/orchestrator/tools/ted_tasks.py`;
  const r = await exec("python3", [script, "--root", root], { on: machine, timeout: 20000 });
  if (r.code !== 0) {
    const msg = String(r.stderr || r.stdout || "").trim();
    if (/No such file|can't open file|No module/i.test(msg)) {
      throw new Error(`遠端尚未部署 ${script}`);
    }
    throw new Error(`遠端腳本失敗 (exit ${r.code}): ${msg.split("\n").pop()}`);
  }
  try {
    return JSON.parse(String(r.stdout).trim());
  } catch {
    throw new Error("遠端輸出不是 JSON");
  }
}

// Per-task details the summary does not carry: open TODOs and code changes from
// artifacts/code_changes.json, and problem nodes from artifacts/topology.json.
// Read-only, one file at a time; a missing or unreadable file just leaves that part out.
const RESOLVED_TODO = new Set(["done", "fixed", "resolved", "closed", "completed"]);

function parseJsonText(text) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function compactCode(d) {
  if (!d) return null;
  return {
    push_status: String(d.push_status ?? ""),
    todos: (d.todos ?? [])
      .filter((t) => !RESOLVED_TODO.has(String(t.status ?? "").toLowerCase()))
      .map((t) => ({
        id: String(t.id ?? ""),
        kind: String(t.kind ?? ""),
        priority: String(t.priority ?? ""),
        status: String(t.status ?? "open").toLowerCase(),
        title: String(t.title ?? ""),
      })),
    commits: (d.commits ?? []).map((c) => ({
      repo: String(c.repo_name ?? ""),
      title: String(c.commit_title ?? ""),
      files: (c.files ?? []).map((f) => ({ path: String(f.path ?? ""), change: String(f.change ?? "") })),
    })),
  };
}

function compactTopology(d) {
  if (!d) return null;
  const counts = { ok: 0, warn: 0, err: 0, muted: 0 };
  const problems = [];
  const walk = (n) => {
    const st = String(n.status ?? "");
    if (st in counts) counts[st] += 1;
    if (st === "err" || st === "warn") {
      problems.push({
        status: st,
        label: String(n.label ?? n.bus ?? ""),
        detail: String(n.detail ?? n.summary ?? ""),
      });
    }
    (n.children ?? []).forEach(walk);
  };
  (d.buses ?? []).forEach(walk);
  return { bmc_ip: String(d.bmc_ip ?? ""), counts, problems };
}

export async function readTaskDetails(machine, root, ids) {
  const out = {};
  await Promise.all(
    ids.map(async (id) => {
      const base = `${root}/orchestrator/tasks/${id}/artifacts`;
      const [code, topo] = await Promise.all([
        readTextFile(`${base}/code_changes.json`, { on: machine }).catch(() => null),
        readTextFile(`${base}/topology.json`, { on: machine }).catch(() => null),
      ]);
      out[id] = { code: compactCode(parseJsonText(code)), topology: compactTopology(parseJsonText(topo)) };
    })
  );
  return out;
}

// Regenerates the source's dashboard through its own command (orchestrator.py dashboard).
// This is the one write the panel asks the source for: it rebuilds the derived files
// (registry.json, share/workflow_dashboard.html, the dashboard index) under the source's lock.
export async function regenerateDashboard(machine, root) {
  const script = `${root}/orchestrator/orchestrator.py`;
  const r = await exec("python3", [script, "dashboard"], { on: machine, cwd: root, timeout: 180000 });
  const log = [r.stdout, r.stderr].map((x) => String(x || "").trim()).filter(Boolean).join("\n");
  const lastLine = log.split("\n").pop() || "";
  if (r.code !== 0) {
    throw new Error(`遠端 dashboard 產生失敗 (exit ${r.code}): ${lastLine}`);
  }
  // The command exits 0 even when generation is skipped; it says so on stderr.
  if (/\[warn\] dashboard generation skipped|\[error\]/.test(log)) {
    throw new Error(`遠端 dashboard 產生失敗: ${lastLine}`);
  }
}

export async function readCacheState() {
  const t = await readTextFile(cacheStatePath()).catch(() => null);
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    return {};
  }
}

async function pullHtml(machine, remotePath) {
  const text = await readTextFile(remotePath, { on: machine });
  if (text == null) throw new Error(`遠端找不到 ${remotePath}`);
  const current = await readTextFile(cacheHtmlPath()).catch(() => null);
  await writeTextFile(cacheHtmlPath(), text, current);
}

// One sync against the source. The fingerprint decides whether the data changed;
// the HTML hash decides whether the local copy must be pulled again.
// `cache` is the state.json record of the last successful pull: {fingerprint, htmlSha, pulledAt}.
// The record is the source of truth for the local copy, so the HTML file is not re-read here.
export async function syncOnce(cfg, root, cache) {
  const data = await fetchState(cfg.machine, root);
  const fingerprint = data.fingerprint ?? null;
  const htmlSha = data.html?.sha256 ?? null;
  const htmlPath = data.html?.path ?? data.dashboard;

  let pulled;
  if (htmlSha != null) {
    // No record (undefined) or a different hash both mean the local copy is stale.
    pulled = cache.htmlSha !== htmlSha;
  } else {
    // Older source without hashes: pull on first run or when the fingerprint changed.
    pulled = cache.htmlSha == null || (fingerprint != null && fingerprint !== cache.fingerprint);
  }

  if (pulled) {
    if (!htmlPath) throw new Error("遠端沒有回報 HTML 路徑");
    await pullHtml(cfg.machine, htmlPath);
  }

  // Write the record only when something changed, so an idle poll does no local writes.
  if (pulled || fingerprint !== cache.fingerprint) {
    const next = {
      fingerprint,
      htmlSha,
      pulledAt: pulled ? new Date().toISOString() : cache.pulledAt ?? null,
    };
    const prevState = await readTextFile(cacheStatePath()).catch(() => null);
    await writeTextFile(cacheStatePath(), JSON.stringify(next, null, 2), prevState);
  }

  return { data, fingerprint, htmlSha, pulled };
}
