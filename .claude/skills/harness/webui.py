"""
webui.py  ·  A browser face for the same harness. Nothing here is a new agent:
it drives agent.Agent and streams what happens to the page as JSON lines.

    python webui.py                         # http://127.0.0.1:8765, agent works in ./workspace
    python webui.py --workdir ~/code/proj   # point it at a real project
    python webui.py --port 9000

What the page gives you on top of the CLI:
  - pick the brain and the subagent brain per message (same transcript, any model)
  - Compare: one prompt, several models side by side, each in its own copy of the workdir
  - Allow / Deny buttons when the agent wants to run a shell command
  - sessions list, branch from any earlier message, Stop at the next step boundary
  - key status for every provider, and a box to set a key for this server process only

Stdlib only. It listens on localhost and refuses requests that do not come from
its own page (Host check + a custom header), because it can run shell commands.
"""
import argparse, json, os, queue, re, shutil, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

import providers as P
from agent import Agent, Session
from tools import READ_ONLY

HERE = Path(__file__).resolve().parent
SUB_RULES = ("You are a read-only research subagent. Explore, then answer "
             "in under 200 words with file paths and line numbers.")
NAME_RX = re.compile(r"^[\w.-]{1,60}$")


class Stopped(Exception):
    """Raised at a step boundary, so the transcript never holds a call without its result."""


# ─── an Agent that reports structured events instead of printing ────────────
class WebAgent(Agent):
    def __init__(self, provider, workdir, emit=None, depth=0, **kw):
        self.emit, self.depth, self.stop = emit or (lambda ev: None), depth, threading.Event()
        super().__init__(provider, workdir, log=self._log, **kw)

    def _log(self, s):
        s = s.strip()
        # replies and tool calls already arrive as structured events; keep the rest
        if not s or s.startswith("-> ") or (re.match(r"\[[\w.:-]+\] ", s) and not s.startswith("[jev]")):
            return
        self.emit({"type": "log", "text": s, "depth": self.depth})

    def step(self):
        if self.stop.is_set():
            raise Stopped()
        self.maybe_compact()
        self.emit({"type": "thinking", "label": self.provider.label, "depth": self.depth})
        reply = self.provider.complete(self.system_prompt(), self.session.transcript(), self.tool_specs())
        self.session.append(reply)
        self.emit({"type": "reply", "depth": self.depth, "label": f"{reply['provider']}:{reply.get('model', '')}",
                   "text": reply["text"], "tool_calls": reply["tool_calls"],
                   "in": reply.get("input_tokens", 0), "out": reply.get("output_tokens", 0)})
        if not reply["tool_calls"]:
            return True
        results = [self.execute(c) for c in reply["tool_calls"]]
        self.session.append({"role": "tool", "results": results})
        return False

    def execute(self, call):
        r = super().execute(call)
        self.emit({"type": "tool_result", "call_id": call["id"], "name": r["name"],
                   "output": r["output"][:8000], "depth": self.depth})
        return r

    def delegate(self, task):
        self.emit({"type": "sub_start", "task": task, "depth": self.depth + 1})
        sub = WebAgent(self.sub_provider or self.provider, self.ws.root, emit=self.emit, depth=self.depth + 1,
                       tools=READ_ONLY, persist=False, mode="build", ask=self.ask,
                       decisions=self.decisions, system_extra=SUB_RULES)
        sub.stop = self.stop
        answer = sub.run(task)
        self.emit({"type": "sub_done", "text": answer, "depth": self.depth + 1})
        return answer


# ─── one request = one Run, with one lane per model ─────────────────────────
class Run:
    def __init__(self):
        self.id, self.q, self.stop = uuid.uuid4().hex[:10], queue.Queue(), threading.Event()
        self.asks, self.lanes = {}, 0

    def emitter(self, lane):
        return lambda ev: self.q.put({**ev, "lane": lane})

    def asker(self, lane):
        def ask(question):
            aid, box = uuid.uuid4().hex[:8], {"ev": threading.Event(), "ok": False}
            self.asks[aid] = box
            self.q.put({"type": "ask", "id": aid, "question": question.strip(), "lane": lane})
            while not box["ev"].wait(0.5):
                if self.stop.is_set():
                    return False
            self.q.put({"type": "asked", "id": aid, "ok": box["ok"], "lane": lane})
            return box["ok"]
        return ask

    def fail(self, lane, text):
        self.lanes += 1
        self.q.put({"type": "error", "text": text, "lane": lane})
        self.q.put({"type": "lane_end", "lane": lane})

    def start(self, lane, agent, text, after=None):
        self.lanes += 1
        agent.emit, agent.ask, agent.stop = self.emitter(lane), self.asker(lane), self.stop

        def go():
            emit = agent.emit
            try:
                emit({"type": "done", "text": agent.run(text)})
            except Stopped:
                emit({"type": "stopped"})
            except Exception as e:                       # API errors, missing keys at call time...
                emit({"type": "error", "text": f"{type(e).__name__}: {e}"})
            finally:
                if after:
                    after()
                self.q.put({"type": "lane_end", "lane": lane})
        threading.Thread(target=go, daemon=True).start()


class State:
    def __init__(self, workdir):
        self.workdir = Path(workdir).expanduser().resolve()
        self.workdir.mkdir(parents=True, exist_ok=True)
        self.agents, self.runs, self.busy = {}, {}, set()
        self.lock = threading.Lock()

    def agent(self, session):
        with self.lock:
            if session not in self.agents:
                self.agents[session] = WebAgent(P.Mock(), self.workdir, session=session)
            return self.agents[session]

    def session(self, name):
        if name in self.agents:
            return self.agents[name].session
        path = self.workdir / ".harness" / "sessions" / f"{name}.jsonl"
        return Session(path) if path.exists() else None


def models_payload():
    providers, aliases = P.registry()
    rows = []
    for n, p in providers.items():
        env = p.get("key_env")
        rows.append({"name": n, "model": P.default_model(n, p), "key_env": env,
                     "key_set": (not env) or bool(os.environ.get(env)), "local": not env,
                     "good_at": p.get("good_at", ""), "base_url": p.get("base_url", "")})
    return {"providers": rows, "ready": P.ready(),
            "aliases": {k: (v if isinstance(v, str) else v["model"]) for k, v in aliases.items()}}


def clean(msg):
    return {k: v for k, v in msg.items() if k != "raw"}


# ─── HTTP ───────────────────────────────────────────────────────────────────
def make_handler(state, allowed_hosts):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):                       # quiet: the page is the log
            pass

        def send_json(self, obj, code=200):
            data = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def guard(self):
            """Only our own page may call the API: blocks DNS rebinding (Host) and
            cross-site form posts (a custom header forces a CORS preflight we never answer)."""
            if self.headers.get("host", "") not in allowed_hosts:
                self.send_json({"error": "bad host"}, 403); return False
            if self.headers.get("x-harness") != "1":
                self.send_json({"error": "missing x-harness header"}, 403); return False
            return True

        def body(self):
            n = int(self.headers.get("content-length") or 0)
            return json.loads(self.rfile.read(n) or b"{}")

        def do_GET(self):
            u = urlparse(self.path)
            if u.path in ("/", "/index.html"):
                data = (HERE / "webui.html").read_bytes()   # read per request: edit, reload
                self.send_response(200)
                self.send_header("content-type", "text/html; charset=utf-8")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if not u.path.startswith("/api/") or not self.guard():
                return self.send_json({"error": "not found"}, 404) if not u.path.startswith("/api/") else None
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                if u.path == "/api/models":
                    return self.send_json(models_payload())
                if u.path == "/api/sessions":
                    return self.send_json(self.sessions())
                if u.path == "/api/history":
                    s = state.session(q.get("session", ""))
                    hist = s.history() if s else []
                    return self.send_json({"head": s.head if s else None, "busy": q.get("session") in state.busy,
                                           "workdir": str(state.workdir),
                                           "messages": [{"id": i, "msg": clean(m)} for i, m in hist]})
                self.send_json({"error": "not found"}, 404)
            except Exception as e:
                self.send_json({"error": f"{type(e).__name__}: {e}"}, 500)

        def sessions(self):
            out = []
            for f in sorted((state.workdir / ".harness" / "sessions").glob("*.jsonl"),
                            key=lambda f: f.stat().st_mtime, reverse=True):
                if f.name.startswith("_sub_"):
                    continue
                title = ""
                with open(f) as fh:
                    for line in fh:
                        m = json.loads(line)["msg"]
                        if m["role"] == "user" and not m.get("compacted"):
                            title = m["text"][:80]; break
                out.append({"name": f.stem, "title": title, "mtime": f.stat().st_mtime})
            return out

        def do_POST(self):
            if not self.guard():
                return
            path = urlparse(self.path).path
            try:
                b = self.body()
                if path == "/api/run":
                    return self.run_chat(b)
                if path == "/api/compare":
                    return self.run_compare(b)
                if path == "/api/answer":
                    run = state.runs.get(b.get("run"))
                    box = run and run.asks.get(b.get("id"))
                    if not box:
                        return self.send_json({"error": "no such question (already answered or run ended)"}, 404)
                    box["ok"] = bool(b.get("allow")); box["ev"].set()
                    return self.send_json({"ok": True})
                if path == "/api/stop":
                    run = state.runs.get(b.get("run"))
                    if run:
                        run.stop.set()
                    return self.send_json({"ok": bool(run)})
                if path == "/api/branch":
                    name = b.get("session", "")
                    if name in state.busy:
                        return self.send_json({"error": "session is running"}, 409)
                    if not state.session(name):
                        return self.send_json({"error": "no such session"}, 404)
                    agent = state.agent(name)
                    target = b.get("id")
                    if target is not None and target not in agent.session.entries:
                        return self.send_json({"error": "no such message"}, 404)
                    agent.session.head = target
                    return self.send_json({"ok": True})
                if path == "/api/keys":
                    return self.set_key(b)
                self.send_json({"error": "not found"}, 404)
            except (ValueError, KeyError) as e:          # bad spec, missing key, bad JSON
                self.send_json({"error": str(e)}, 400)
            except Exception as e:
                self.send_json({"error": f"{type(e).__name__}: {e}"}, 500)

        def set_key(self, b):
            if self.client_address[0] not in ("127.0.0.1", "::1"):
                return self.send_json({"error": "keys can only be set from this machine"}, 403)
            envs = {p["key_env"] for p in P.registry()[0].values() if p.get("key_env")}
            env = b.get("env")
            if env not in envs:
                return self.send_json({"error": f"{env!r} is not a provider key variable"}, 400)
            if b.get("value"):
                os.environ[env] = b["value"].strip()
            else:
                os.environ.pop(env, None)
            return self.send_json(models_payload())

        def run_chat(self, b):
            name = b.get("session") or "default"
            if not NAME_RX.match(name):
                return self.send_json({"error": "session names: letters, digits, . _ - (max 60)"}, 400)
            brain = P.make_provider(b.get("model") or "mock")
            sub = P.make_provider(b["sub"]) if b.get("sub") else None
            with state.lock:
                if name in state.busy:
                    return self.send_json({"error": f"session {name!r} is already running"}, 409)
                state.busy.add(name)
            agent = state.agent(name)
            agent.provider, agent.sub_provider = brain, sub
            agent.mode = "plan" if b.get("mode") == "plan" else "build"
            agent.yolo = bool(b.get("yolo"))
            run = Run()
            run.start("main", agent, b.get("text", ""), after=lambda: state.busy.discard(name))
            self.stream(run)

        def run_compare(self, b):
            specs = [s.strip() for s in b.get("models", []) if s.strip()][:8]
            if not specs:
                return self.send_json({"error": "pick at least one model"}, 400)
            run, stamp = Run(), time.strftime("%Y%m%d-%H%M%S")
            for spec in specs:
                try:
                    brain = P.make_provider(spec)
                except (ValueError, KeyError) as e:
                    run.fail(spec, str(e)); continue
                # same start for everyone: a fresh copy of the workdir per model
                run_dir = HERE / "runs" / re.sub(r"[^\w.-]+", "_", spec)
                shutil.rmtree(run_dir, ignore_errors=True)
                shutil.copytree(state.workdir, run_dir, ignore=shutil.ignore_patterns(".harness", ".git"))
                agent = WebAgent(brain, run_dir, session=f"compare-{stamp}",
                                 mode="plan" if b.get("mode") == "plan" else "build", yolo=bool(b.get("yolo")))
                run.start(spec, agent, b.get("text", ""))
            self.stream(run)

        def stream(self, run):
            state.runs[run.id] = run
            self.send_response(200)
            self.send_header("content-type", "application/x-ndjson")
            self.send_header("cache-control", "no-cache")
            self.end_headers()
            ended, alive = 0, True
            try:
                self.wfile.write((json.dumps({"type": "run", "id": run.id}) + "\n").encode())
                while ended < run.lanes:
                    ev = run.q.get()
                    ended += ev["type"] == "lane_end"
                    if alive:
                        try:
                            self.wfile.write((json.dumps(ev) + "\n").encode())
                            self.wfile.flush()
                        except OSError:                  # tab closed: stop at the next step boundary
                            alive = False
                            run.stop.set()
            finally:
                state.runs.pop(run.id, None)
    return H


def main():
    ap = argparse.ArgumentParser(description="tinyharness in the browser")
    ap.add_argument("--workdir", default=str(HERE / "workspace"), help="folder the agent works in")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    a = ap.parse_args()
    state = State(a.workdir)
    hosts = {f"{h}:{a.port}" for h in ("127.0.0.1", "localhost", "[::1]", a.host)}
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(state, hosts))
    srv.daemon_threads = True
    print(f"tinyharness web UI on http://{'localhost' if a.host in ('127.0.0.1', '0.0.0.0') else a.host}:{a.port}")
    print(f"agent workdir: {state.workdir}")
    if a.host not in ("127.0.0.1", "localhost", "::1"):
        print("warning: listening beyond localhost. Anyone who can reach this port can run shell commands here.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
