"""Summarise TED orchestrator tasks (orchestrator/tasks/*/task_state.json) for the Issue Panel.

Same source as TED's share/workflow_dashboard.html, so the panel and the dashboard agree.
Usage: python ted_tasks.py [--root <ted root>]
Root resolution: --root, env TED_ROOT, then W:/honjayt/Tools/ted.
"""

import argparse
import json
import os
import pathlib
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

DEFAULT_ROOT = "W:/honjayt/Tools/ted"
FINISHED = {"done", "completed", "closed", "merged", "archived"}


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="")
    args = ap.parse_args()
    root = pathlib.Path(args.root or os.environ.get("TED_ROOT") or DEFAULT_ROOT)
    tasks_dir = root / "orchestrator" / "tasks"
    out = {"root": str(root), "dashboard": str(root / "share" / "workflow_dashboard.html"), "tasks": [], "errors": []}
    if not tasks_dir.is_dir():
        out["errors"].append("找不到 %s" % tasks_dir)
    else:
        for p in sorted(tasks_dir.glob("*/task_state.json")):
            try:
                out["tasks"].append(summarise(p))
            except Exception as exc:  # keep going; one bad file must not hide the rest
                out["errors"].append("%s: %s" % (p.parent.name, exc))
    out["tasks"].sort(key=lambda t: (t["finished"], not t["attention"], t["id"]))
    tasks = out["tasks"]
    out["kpi"] = {
        "total": len(tasks),
        "active": sum(1 for t in tasks if not t["finished"] and t["status"] != "blocked"),
        "blocked": sum(1 for t in tasks if t["status"] == "blocked"),
        "attention": sum(1 for t in tasks if t["attention"]),
    }
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
