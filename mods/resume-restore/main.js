import { View, div } from "gpui-kit";
import { exec, appHome, checking } from "herdr";

// Once per app start: type each terminal's `agent.resume` label into terminals that fell back to a
// plain shell (core loss). scripts/agent-resume.ps1 never touches a terminal still running an agent.
export default class ResumeRestore extends View {
  init(_props, cx) {
    if (checking()) return;
    const last = Number(localStorage.getItem("last") ?? 0);
    if (Date.now() - last < 120000) return; // hot reload / second copy
    localStorage.setItem("last", String(Date.now()));
    cx.spawn(async () => {
      try {
        const r = await exec("pwsh", ["-NoProfile", "-File", appHome() + "/scripts/agent-resume.ps1", "restore"], { timeout: 120000 });
        console.log("resume-restore:", r.stdout.trim());
      } catch (e) {
        console.log("resume-restore failed:", String(e));
      }
    });
  }
  render() { return div().size(0); }
}
