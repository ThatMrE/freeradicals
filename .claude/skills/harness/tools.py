"""
tools.py  ·  The hands. Each tool = a JSON schema the model sees + a Python
function the harness runs. The model never executes anything itself; it only
ASKS. The harness decides (permissions) and does (execution).

Article mapping:
  read / write / edit / bash  -> Pi's four default tools
  edit = surgical find/replace -> Pi "surgical edits"
  big output -> file on disk + tail in prompt -> Pi "truncation"
  ls / grep  -> the read-only kit a subagent gets (OpenCode explore subagent)
  skill_view -> Hermes lazy-loaded skills
  remember   -> Hermes MEMORY.md (agent-writable memory)
"""
import os, re, subprocess, time, uuid
from pathlib import Path

MAX_LINES = 200          # anything longer goes to disk, tail goes to the model
MAX_CHARS = 20_000


class Workspace:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.state = self.root / ".harness"
        (self.state / "outputs").mkdir(parents=True, exist_ok=True)

    def path(self, p):
        """Resolve inside the workspace only. A cheap but real sandbox."""
        full = (self.root / p).resolve()
        if full != self.root and self.root not in full.parents:
            raise PermissionError(f"{p} is outside the workspace")
        return full

    def clip(self, text):
        """Pi-style truncation: keep the prompt small, keep the data findable."""
        lines = text.splitlines()
        if len(lines) <= MAX_LINES and len(text) <= MAX_CHARS:
            return text
        f = self.state / "outputs" / f"{time.strftime('%H%M%S')}-{uuid.uuid4().hex[:6]}.txt"
        f.write_text(text)
        tail = "\n".join(lines[-MAX_LINES:])[-MAX_CHARS:]
        return (f"[output was {len(lines)} lines; full text saved to {f.relative_to(self.root)}. "
                f"Use read or grep on that file if you need more.]\n...\n{tail}")


# ─── tool implementations: (workspace, args) -> str ─────────────────────────
def t_read(ws, a):
    lines = ws.path(a["path"]).read_text(errors="replace").splitlines()
    start = int(a.get("offset", 1)) - 1
    chunk = lines[start:start + int(a.get("limit", 400))]
    return "\n".join(f"{i + start + 1:5}| {l}" for i, l in enumerate(chunk)) or "(empty file)"


def t_write(ws, a):
    p = ws.path(a["path"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(a["content"])
    return f"wrote {len(a['content'])} chars to {a['path']}"


def t_edit(ws, a):
    p = ws.path(a["path"])
    text = p.read_text()
    n = text.count(a["old"])
    if n != 1:   # refusing ambiguity is what makes edits safe
        return f"error: 'old' matched {n} times; it must match exactly once. Add more context."
    p.write_text(text.replace(a["old"], a["new"]))
    return f"edited {a['path']}"


def t_bash(ws, a):
    r = subprocess.run(a["command"], shell=True, cwd=ws.root, capture_output=True,
                       text=True, timeout=int(a.get("timeout", 120)))
    return ws.clip(f"exit={r.returncode}\n{r.stdout}{r.stderr}")


def t_ls(ws, a):
    base = ws.path(a.get("path", "."))
    out = []
    for p in sorted(base.rglob("*") if a.get("recursive") else base.iterdir()):
        if ".harness" in p.parts or ".git" in p.parts:
            continue
        out.append(str(p.relative_to(ws.root)) + ("/" if p.is_dir() else ""))
    return ws.clip("\n".join(out) or "(empty)")


def t_grep(ws, a):
    rx = re.compile(a["pattern"])
    hits = []
    for p in ws.path(a.get("path", ".")).rglob("*"):
        if not p.is_file() or ".harness" in p.parts or ".git" in p.parts:
            continue
        try:
            for i, line in enumerate(p.read_text(errors="ignore").splitlines(), 1):
                if rx.search(line):
                    hits.append(f"{p.relative_to(ws.root)}:{i}: {line.strip()[:200]}")
        except OSError:
            pass
    return ws.clip("\n".join(hits) or "(no matches)")


def t_skill_view(ws, a):
    f = ws.root / "skills" / a["name"] / "SKILL.md"
    return f.read_text() if f.exists() else f"no skill named {a['name']}"


def t_remember(ws, a):
    with open(ws.root / "MEMORY.md", "a") as f:
        f.write(f"- {a['fact'].strip()}\n")
    return "saved to MEMORY.md (loads into every future session)"


def S(props, required):                      # schema shorthand
    return {"type": "object", "properties": props, "required": required}


STR, INT, BOOL = {"type": "string"}, {"type": "integer"}, {"type": "boolean"}

TOOLS = {
    "read": ({"description": "Read a text file with line numbers.",
              "params": S({"path": STR, "offset": INT, "limit": INT}, ["path"])}, t_read),
    "write": ({"description": "Create or overwrite a file.",
               "params": S({"path": STR, "content": STR}, ["path", "content"])}, t_write),
    "edit": ({"description": "Replace one exact, unique snippet 'old' with 'new' in a file.",
              "params": S({"path": STR, "old": STR, "new": STR}, ["path", "old", "new"])}, t_edit),
    "bash": ({"description": "Run a shell command in the workspace. Long output is saved to a file.",
              "params": S({"command": STR, "timeout": INT}, ["command"])}, t_bash),
    "ls": ({"description": "List files.", "params": S({"path": STR, "recursive": BOOL}, [])}, t_ls),
    "grep": ({"description": "Regex search across files.",
              "params": S({"pattern": STR, "path": STR}, ["pattern"])}, t_grep),
    "skill_view": ({"description": "Load the full instructions of a skill listed in the system prompt.",
                    "params": S({"name": STR}, ["name"])}, t_skill_view),
    "remember": ({"description": "Save a durable fact or lesson to MEMORY.md for future sessions.",
                  "params": S({"fact": STR}, ["fact"])}, t_remember),
    # "delegate" is defined in agent.py because it needs to spawn an Agent.
}

READ_ONLY = ["read", "ls", "grep"]


def specs(names):
    return [{"name": n, **TOOLS[n][0]} for n in names if n in TOOLS]


# ─── permissions: the policy layer, separate from the loop ──────────────────
def permission(tool, args, mode, yolo=False):
    """Returns 'allow' | 'deny:<reason>' | 'ask'. OpenCode's insight: plan vs
    build mode is not a different loop, just one different rule here."""
    if mode == "plan" and tool in ("write", "edit") and Path(args.get("path", "")).name != "plan.md":
        return "deny:plan mode. You may only write plan.md. Ask the user to switch to build mode."
    if mode == "plan" and tool == "bash":
        return "deny:plan mode. No shell commands until the user switches to build mode."
    if tool == "bash" and not yolo:
        return "ask"
    return "allow"
