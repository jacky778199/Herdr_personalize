# TED 遠端交接手冊（ted-honjayt）

給在遠端（`ted-honjayt`，`/workspace/honjayt/ted`）執行的 agent 使用。
本地 Herdr 的 issue-panel 只讀取遠端；**TED 目錄只能在遠端修改**。

## 0. 背景與契約

本地面板每次同步會在遠端執行：

```
python3 <ROOT>/orchestrator/tools/ted_tasks.py --root <ROOT>
```

- 標準輸出必須是 **一行 JSON**，exit code 0。
- 面板用 `fingerprint` 判斷資料有沒有變；用 `html.sha256` 判斷要不要重新拉取 `share/workflow_dashboard.html`。
- 面板不會寫入遠端，遠端腳本也**不得寫入** TED 目錄（唯讀）。

## 1. 新增 `orchestrator/tools/ted_tasks.py`

要求：

- Python 3.10 相容，只用標準函式庫。
- 沒有 W: 或其他寫死的預設路徑。`--root` 未給時讀環境變數 `TED_ROOT`，都沒有就 exit 2。
- 唯讀：不建立、不修改、不刪除任何檔案。
- 輸出欄位（相容舊版，另外新增 `schema`、`fingerprint`、`html`）：

| 欄位 | 說明 |
|---|---|
| `schema` | 固定 `2` |
| `root` | 絕對路徑 |
| `dashboard` | 同 `html.path`（舊欄位，保留） |
| `html` | `{path, sha256, size, mtime}`；檔案不存在時為 `null` |
| `fingerprint` | 下方演算法的結果；沒有任何變化時必須不變 |
| `tasks` | 同舊版 |
| `errors` | 同舊版 |
| `kpi` | 同舊版 |

**fingerprint 演算法（必須照做，驗收會重算）：**

```
files = orchestrator/tasks/*/task_state.json（排序）+ share/workflow_dashboard.html（若存在）
h = sha256()
for p in files（依相對路徑排序）:
    h.update(相對路徑的 UTF-8 + b"\0")
    h.update(p 內容的 sha256 十六進位字串 + b"\n")
fingerprint = h.hexdigest()
```

**檔案內容（建立 `orchestrator/tools/ted_tasks.py`）：**

```python
"""Summarise TED orchestrator tasks for the Herdr issue panel (read-only).

Usage: python3 orchestrator/tools/ted_tasks.py --root <ted root>
Prints one JSON line. Never writes into the TED folder.
"""

import argparse
import hashlib
import json
import os
import pathlib
import sys
from datetime import datetime, timezone

FINISHED = {"done", "completed", "closed", "merged", "archived"}
HTML_REL = pathlib.PurePosixPath("share/workflow_dashboard.html")


def attention(state):
    reasons = []
    status = str(state.get("status") or "").lower()
    plan = str(state.get("plan_status") or "").lower()
    if status == "blocked":
        reasons.append("任務 blocked")
    if plan == "pending_approval":
        reasons.append("計畫待你核准")
    for st in state.get("stages") or []:
        if str(st.get("status") or "").lower() in ("blocked", "failed"):
            reasons.append("階段 %s %s" % (st.get("name") or st.get("id"), st.get("status")))
    return reasons


def summarise(path):
    with open(path, encoding="utf-8") as f:
        s = json.load(f)
    stages = [
        {
            "id": st.get("id"),
            "name": st.get("name") or st.get("id"),
            "status": str(st.get("status") or "pending").lower(),
            "note": st.get("note") or "",
        }
        for st in (s.get("stages") or [])
    ]
    cur_id = s.get("current_stage")
    cur_idx = next((i for i, st in enumerate(stages) if st["id"] == cur_id), -1)
    if cur_idx < 0:
        cur_idx = next((i for i, st in enumerate(stages) if st["status"] in ("in_progress", "blocked")), -1)
    status = str(s.get("status") or "active").lower()
    reasons = attention(s)
    return {
        "id": s.get("task_id") or path.parent.name,
        "title": s.get("title") or "",
        "type": s.get("type") or "",
        "platform": s.get("platform") or "",
        "priority": s.get("priority") or "",
        "status": status,
        "plan_status": str(s.get("plan_status") or "").lower(),
        "finished": status in FINISHED,
        "stages": stages,
        "current_index": cur_idx,
        "current_name": stages[cur_idx]["name"] if cur_idx >= 0 else "",
        "done_count": sum(1 for st in stages if st["status"] in ("done", "skipped")),
        "attention": [] if status in FINISHED else reasons,
        "updated_at": s.get("updated_at") or "",
        "mr_count": len(s.get("mrs") or []),
    }


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def fingerprint(root, files):
    h = hashlib.sha256()
    for p in sorted(files, key=lambda x: x.relative_to(root).as_posix()):
        h.update(p.relative_to(root).as_posix().encode("utf-8") + b"\0")
        h.update(sha256_file(p).encode("ascii") + b"\n")
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=os.environ.get("TED_ROOT", ""))
    args = ap.parse_args()
    if not args.root:
        print("error: --root is required (or set TED_ROOT)", file=sys.stderr)
        return 2
    root = pathlib.Path(args.root).resolve()
    if not (root / "orchestrator").is_dir():
        print("error: %s has no orchestrator/ folder" % root, file=sys.stderr)
        return 2

    tasks_dir = root / "orchestrator" / "tasks"
    html = root / HTML_REL
    out = {"schema": 2, "root": str(root), "dashboard": str(html), "tasks": [], "errors": []}

    state_files = sorted(tasks_dir.glob("*/task_state.json")) if tasks_dir.is_dir() else []
    if not tasks_dir.is_dir():
        out["errors"].append("找不到 %s" % tasks_dir)
    for p in state_files:
        try:
            out["tasks"].append(summarise(p))
        except Exception as exc:  # one bad file must not hide the rest
            out["errors"].append("%s: %s" % (p.parent.name, exc))

    if html.is_file():
        st = html.stat()
        out["html"] = {
            "path": str(html),
            "sha256": sha256_file(html),
            "size": st.st_size,
            "mtime": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat(timespec="seconds"),
        }
    else:
        out["html"] = None
        out["errors"].append("找不到 %s" % html)

    files = state_files + ([html] if html.is_file() else [])
    out["fingerprint"] = fingerprint(root, files)

    out["tasks"].sort(key=lambda t: (t["finished"], not t["attention"], t["id"]))
    tasks = out["tasks"]
    out["kpi"] = {
        "total": len(tasks),
        "active": sum(1 for t in tasks if not t["finished"] and t["status"] != "blocked"),
        "blocked": sum(1 for t in tasks if t["status"] == "blocked"),
        "attention": sum(1 for t in tasks if t["attention"]),
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

## 2. 提交到 TED 倉庫（只提交 ted_tasks.py）

**狀態（已完成）**：`orchestrator/tools/ted_tasks.py` 已部署，並以 commit `81a70a72` 提交（只含這一個檔案）。

注意事項（已確認）：
- `orchestrator/` 整個目錄在 git 中是未追蹤狀態，`orchestrator.py` 不在 HEAD 中，因此不能只提交其中的鎖相關 hunk。本次不提交 `orchestrator/` 的其他檔案。
- 倉庫的 pre-commit 鉤子（`core.hooksPath=.agent/hooks`）會重新產生 `.agent/skills/INDEX.generated.md` 並自動 `git add`。提交時若要避免夾帶這個檔案，需要先 `git restore --staged .agent/skills/INDEX.generated.md`，並用 `git commit --no-verify`。

```sh
cd /workspace/honjayt/ted
git add orchestrator/tools/ted_tasks.py
git diff --cached --name-only                    # 必須只有 orchestrator/tools/ted_tasks.py
git commit --no-verify -m "feat(ted): read-only ted_tasks.py summary for the Herdr issue panel (fingerprint + html sha256)"
```

- 不要 `git push`，除非另外被要求。
- 不要 `git add -A`、不要 `git stash`、不要 `git checkout` 其他檔案。
- 不要修改 `task_state.json`、`share/workflow_dashboard.html` 或任何其他 TED 檔案。

## 3. 自我驗收（回報前必跑）

```sh
cd /workspace/honjayt/ted
python3 orchestrator/tools/ted_tasks.py --root /workspace/honjayt/ted > /tmp/ted1.json; echo "exit=$?"
python3 orchestrator/tools/ted_tasks.py --root /workspace/honjayt/ted > /tmp/ted2.json
python3 -c 'import json;a=json.load(open("/tmp/ted1.json"));b=json.load(open("/tmp/ted2.json"));print(a["schema"],a["fingerprint"]==b["fingerprint"],a["html"]["sha256"])'
sha256sum share/workflow_dashboard.html          # 必須與上面 html.sha256 相同
python3 -c "import fcntl; print('fcntl ok')"
python3 orchestrator/orchestrator.py status | head -3
git status --short orchestrator/tools/ orchestrator/orchestrator.py   # 應無輸出（已提交）
```

預期：`schema` 為 2、兩次 fingerprint 相同、`html.sha256` 與 `sha256sum` 相同、exit 0。

## 4. 回報內容

請回報：

1. commit hash 與 `git show --stat HEAD` 的結果（只有兩個檔案）。
2. 兩次執行的 `fingerprint`，以及 `html.sha256`。
3. `ted_tasks.py` 的輸出前 30 行（或 `python3 -m json.tool` 的鍵列表）。
4. 任何與本手冊不符的地方（例如 `git diff` 發現 `orchestrator.py` 有其他改動）。

## 5. 本地驗收（由本地 agent 執行）

本地會透過 `hc exec --on ted-honjayt` 做以下檢查，全部通過才算完成：

- 遠端腳本 exit 0，輸出 JSON 含 `schema: 2`、`fingerprint`、`html.sha256`。
- 重複執行 fingerprint 不變（TED 不被修改，因此不另外做變更測試）。
- 本地快取 HTML 的 `sha256` 與遠端相同。
- `herdr-app check mods/issue-panel` 通過，面板狀態無錯誤。
