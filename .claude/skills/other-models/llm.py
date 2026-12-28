"""
providers.py  ·  The ONLY file that knows which models exist.

Also a standalone tool: one stdlib-only file you can copy into any project
(the other-models plugin ships it as llm.py).
    from llm import ask, ask_many, chat
    ask("grok", "Two-line summary of CRISPR base editing?")
    python llm.py grok,gemini,openai:<model-id> "same prompt, three models"
    python llm.py --list

Big idea: the harness keeps ONE neutral transcript. Each provider is a
translator: neutral -> wire format (request) and wire format -> neutral (reply).
Swap the translator and the same agent runs on a different brain.

Neutral message shapes:
  {"role": "user", "text": "..."}
  {"role": "assistant", "text": "...", "tool_calls": [{"id","name","args"}],
   "provider": "gemini", "model": "gemini-...",
   "raw": <native blob, echoed back verbatim if same provider AND model>}
  {"role": "tool", "results": [{"id","name","output"}]}

Neutral tool spec:
  {"name": "...", "description": "...", "params": <JSON schema object>}
"""
import json, os, re, time, uuid, urllib.request, urllib.error
from pathlib import Path

# ─────────────────────────────── the model registry ────────────────────────
# One row per provider. "api" picks the translator class (the dialect), the
# rest is plain data. Adding a brain that speaks the OpenAI dialect is a row
# here or in models.json, never new code.
#   model:   default model id ("" = you must name one, e.g. openai:<model-id>)
#   good_at: what the Jev router is told about this brain
# Model IDs change often. Override any default with <NAME>_MODEL (CLAUDE_MODEL,
# GROK_MODEL, OPENAI_MODEL...) and any endpoint with <NAME>_BASE_URL.
PROVIDERS = {
    "claude": {"api": "anthropic", "key_env": "ANTHROPIC_API_KEY", "model": "claude-sonnet-5-5",
               "good_at": "long multi-step coding, careful edits across many files, tool-heavy agentic work"},
    "gemini": {"api": "gemini", "key_env": "GEMINI_API_KEY", "model": "gemini-flash-latest",
               "good_at": "very long documents or huge context, quick cheap questions, multimodal input"},
    "grok": {"api": "openai", "base_url": "https://api.x.ai/v1", "key_env": "XAI_API_KEY", "model": "grok-4.6",
             "good_at": "current events or social media context, blunt brainstorming, quick takes"},
    # Gemini again, through Google's OpenAI-compatible door: the key goes in Authorization: Bearer.
    # Use it where a proxy can only inject Bearer tokens (e.g. Claude Code cloud network secrets).
    "gemini-oai": {"api": "openai", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
                   "key_env": "GEMINI_API_KEY", "model": "gemini-flash-latest",
                   "good_at": "same as gemini, reached through the OpenAI dialect"},
    "openai": {"api": "openai", "base_url": "https://api.openai.com/v1", "key_env": "OPENAI_API_KEY", "model": "",
               "good_at": "general coding and reasoning, structured output"},
    "openrouter": {"api": "openai", "base_url": "https://openrouter.ai/api/v1", "key_env": "OPENROUTER_API_KEY",
                   "model": "", "good_at": "one key for hundreds of hosted models, good for trying a new one"},
    "deepseek": {"api": "openai", "base_url": "https://api.deepseek.com/v1", "key_env": "DEEPSEEK_API_KEY",
                 "model": "deepseek-chat", "good_at": "cheap general coding"},
    "mistral": {"api": "openai", "base_url": "https://api.mistral.ai/v1", "key_env": "MISTRAL_API_KEY",
                "model": "mistral-large-latest", "good_at": "general tasks, European hosting"},
    "groq": {"api": "openai", "base_url": "https://api.groq.com/openai/v1", "key_env": "GROQ_API_KEY",
             "model": "", "good_at": "very fast replies from open-weight models"},
    "ollama": {"api": "openai", "base_url": "http://localhost:11434/v1", "key_env": None, "model": "",
               "good_at": "local and private, free, small tasks, works offline"},
}


class MissingKey(KeyError):
    """A KeyError (so old `except KeyError` still works) that prints like a sentence."""
    def __str__(self):
        return self.args[0]


def _env(name, suffix):
    return re.sub(r"\W", "_", name).upper() + suffix


PROXY_PLACEHOLDER = "proxy-injected"


def _via_proxy(key_env):
    """Is a network proxy adding the real key? Then send a placeholder it overwrites.
    On by itself in Claude Code cloud sessions (CLAUDE_CODE_REMOTE=true), where saved
    network secrets live in the proxy. KEYS_VIA_PROXY=1 or 0 forces it on or off.
    Anthropic keys never go through one."""
    forced = os.getenv("KEYS_VIA_PROXY")
    on = forced not in ("0", "false", "") if forced is not None else os.getenv("CLAUDE_CODE_REMOTE") == "true"
    return on and key_env != "ANTHROPIC_API_KEY"


def _key(key_env):
    if not key_env:                              # local servers (Ollama, LM Studio) need none
        return ""
    if os.environ.get(key_env):
        return os.environ[key_env]
    if _via_proxy(key_env):
        return PROXY_PLACEHOLDER
    raise MissingKey(f"{key_env} is not set")


def registry():
    """Built-in providers plus whatever models.json adds: (providers, aliases).
    Read on every call. The file is tiny, and an edit takes effect at the next /model."""
    path = Path(os.getenv("TINYHARNESS_MODELS") or Path(__file__).with_name("models.json"))
    try:
        extra = json.loads(path.read_text()) if path.exists() else {}
    except json.JSONDecodeError as e:
        raise ValueError(f"{path} is not valid JSON: {e}") from None
    providers = {k: dict(v) for k, v in PROVIDERS.items()}
    for name, p in extra.get("providers", {}).items():
        name = name.lower()
        providers[name] = {"api": "openai", "key_env": None, "model": "", **providers.get(name, {}), **p}
    return providers, {k.lower(): v for k, v in extra.get("aliases", {}).items()}


def default_model(name, cfg=None):
    cfg = cfg if cfg is not None else registry()[0].get(name, {})
    return os.getenv(_env(name, "_MODEL")) or cfg.get("model", "")


def resolve(spec, model=None, _depth=0):
    """'claude' | 'openai:<model-id>' | 'ollama:llama3.2:3b' | an alias from models.json
    -> (provider name, model id, provider config). Only the FIRST colon splits."""
    providers, aliases = registry()
    spec = spec.strip()
    alias = aliases.get(spec.lower())
    if alias is not None and _depth < 5:
        return resolve(alias if isinstance(alias, str) else alias["model"], model, _depth + 1)
    name, _, tail = spec.partition(":")
    name = name.lower()
    if name not in providers:
        raise ValueError(f"unknown model {spec!r}. Providers: {', '.join(providers)}"
                         + (f". Aliases: {', '.join(aliases)}" if aliases else ""))
    return name, model or tail or default_model(name, providers[name]), providers[name]


def describe(spec):
    """One line on what a brain is good at, for the Jev router."""
    _, aliases = registry()
    alias = aliases.get(spec.strip().lower())
    if isinstance(alias, dict) and alias.get("for"):
        return alias["for"]
    try:
        name, model, cfg = resolve(spec)
    except ValueError:
        return "general purpose model"
    return cfg.get("good_at") or f"{name} model {model}".strip()


def ready():
    """Providers you can use right now with no extra typing: key set, default model known."""
    providers, _ = registry()
    return [n for n, p in providers.items()
            if p.get("key_env") and os.environ.get(p["key_env"]) and default_model(n, p)]


def check_key(name, cfg=None, timeout=15):
    """Ask the provider's free models endpoint whether its key works. Spends no tokens.
    Through a proxy this is the only way to tell a saved key from a missing one."""
    cfg = cfg if cfg is not None else registry()[0][name]
    env = cfg.get("key_env")
    try:
        key = _key(env)
    except MissingKey:
        return "missing"
    if cfg["api"] == "anthropic":
        url, headers = "https://api.anthropic.com/v1/models", {"x-api-key": key, "anthropic-version": "2023-06-01"}
    else:
        base = os.getenv(_env(name, "_BASE_URL")) or cfg.get("base_url") or PROVIDERS["gemini-oai"]["base_url"]
        if cfg["api"] == "gemini":                   # the Bearer door, which a proxy can fill
            base = PROVIDERS["gemini-oai"]["base_url"]
        # OpenRouter's model list is public, so it would pass with any key: ask about the key itself
        url = base.rstrip("/") + ("/key" if "openrouter.ai" in base else "/models")
        headers = {"authorization": f"Bearer {key}"} if key else {}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout):
            return "key accepted" if env else "running"
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return "no key saved in the proxy" if key == PROXY_PLACEHOLDER else f"key rejected ({e.code})"
        return f"HTTP {e.code}"
    except (urllib.error.URLError, OSError) as e:
        return "not running" if not env else f"unreachable ({getattr(e, 'reason', e)})"


def catalog(current=None, check=False):
    """The table behind `--list` and `/models`. check=True tests every key (see check_key)."""
    providers, aliases = registry()
    checks = {}
    if check:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(len(providers)) as pool:
            checks = dict(zip(providers, pool.map(lambda n: check_key(n, providers[n]), providers)))
    rows = []
    for n, p in providers.items():
        model = default_model(n, p) or f"(none: use {n}:<model-id>)"
        env = p.get("key_env")
        # Without check, "via proxy" only means the proxy would be asked: nothing here can see
        # which network secrets were saved, so say so instead of implying the key exists.
        key = ("no key needed" if not env else f"{env} set" if os.environ.get(env)
               else f"{env} via proxy, if saved" if _via_proxy(env) else f"{env} MISSING")
        if check and checks[n] != "missing":
            key = (f"{env} set" if env and os.environ.get(env) else f"{env} via proxy" if env
                   else "no key needed") + f": {checks[n]}"
        rows.append(f"{'*' if n == current else ' '} {n:<11} {model:<36} {key}")
    for a, v in aliases.items():
        rows.append(f"  {a:<11} -> {v if isinstance(v, str) else v['model']}")
    if not check and any(_via_proxy(p.get("key_env")) and not os.environ.get(p.get("key_env") or "")
                         for p in providers.values() if p.get("key_env")):
        rows.append("\n(--check tests each key with a free request, to see which ones the proxy has)")
    return "\n".join(rows)


def _timeout():
    """Seconds to wait for one reply. LLM_TIMEOUT overrides the default of 300:
    a long, think-heavy prompt can take Gemini longer than that."""
    try:
        return max(1.0, float(os.getenv("LLM_TIMEOUT") or 300))
    except ValueError:
        raise ValueError(f"LLM_TIMEOUT must be a number of seconds, not {os.getenv('LLM_TIMEOUT')!r}") from None


def _post(url, headers, body, retries=4):
    """Tiny HTTP client with backoff on rate limits / server errors."""
    data = json.dumps(body).encode()
    timeout = _timeout()
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=data, method="POST",
                                     headers={"content-type": "application/json", **headers})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except TimeoutError:                         # the model is still thinking: retrying restarts it
            raise RuntimeError(f"no reply from {url} within {timeout:g}s; set LLM_TIMEOUT "
                               f"(or --timeout) higher for long prompts") from None
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:2000]
            out_of_quota = e.code == 429 and any(w in detail.lower() for w in ("quota", "credit", "billing"))
            if e.code in (429, 500, 502, 503, 529) and attempt < retries and not out_of_quota:
                time.sleep(2 ** attempt)
                continue
            hint = ""
            if e.code in (401, 403) and any(PROXY_PLACEHOLDER in v for v in headers.values()):
                hint = (" [no key reached this host: save one as a network secret for it in the "
                        "cloud environment's settings, or export the key variable]")
            raise RuntimeError(f"HTTP {e.code} from {url}{hint}: {detail}") from None
        except urllib.error.URLError as e:           # nothing listening (e.g. Ollama not running)
            raise RuntimeError(f"cannot reach {url}: {e.reason}") from None


class _Brain:
    """Shared by the three translators."""
    name, model = "", ""

    @property
    def label(self):
        return f"{self.name}:{self.model}"

    def _mine(self, m):
        """Echo a stored raw blob only to the exact model that produced it. Reasoning
        state (thinking blocks, thought signatures) does not transfer between models."""
        return bool(m.get("raw")) and m.get("provider") == self.name and m.get("model", self.model) == self.model


def _new_id():
    return "call_" + uuid.uuid4().hex[:12]


# ───────────────────────────── Claude (Anthropic Messages API) ─────────────
class Claude(_Brain):
    name = "claude"

    def __init__(self, model=None):
        self.model = model or default_model("claude")
        self.key = _key("ANTHROPIC_API_KEY")

    def _wire(self, messages):
        out = []
        for m in messages:
            if m["role"] == "user":
                out.append({"role": "user", "content": m["text"]})
            elif m["role"] == "assistant":
                if self._mine(m):
                    content = m["raw"]          # keeps thinking blocks intact
                else:
                    content = [{"type": "text", "text": m["text"]}] if m.get("text") else []
                    content += [{"type": "tool_use", "id": c["id"], "name": c["name"],
                                 "input": c["args"]} for c in m.get("tool_calls", [])]
                out.append({"role": "assistant", "content": content or [{"type": "text", "text": "(no text)"}]})
            elif m["role"] == "tool":
                out.append({"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": r["id"], "content": r["output"]}
                    for r in m["results"]]})
        return out

    def complete(self, system, messages, tools):
        body = {"model": self.model, "max_tokens": 8192, "messages": self._wire(messages)}
        if system:
            body["system"] = system
        if tools:
            body["tools"] = [{"name": t["name"], "description": t["description"],
                              "input_schema": t["params"]} for t in tools]
        r = _post("https://api.anthropic.com/v1/messages",
                  {"x-api-key": self.key, "anthropic-version": "2023-06-01"}, body)
        blocks = r["content"]
        return {
            "role": "assistant", "provider": self.name, "model": self.model, "raw": blocks,
            "text": "".join(b["text"] for b in blocks if b["type"] == "text"),
            "tool_calls": [{"id": b["id"], "name": b["name"], "args": b["input"]}
                           for b in blocks if b["type"] == "tool_use"],
            "input_tokens": r.get("usage", {}).get("input_tokens", 0),
            "output_tokens": r.get("usage", {}).get("output_tokens", 0),
        }


# ───────────────────────────── Gemini (generateContent) ────────────────────
class Gemini(_Brain):
    name = "gemini"
    # Gemini 3+ requires the model's "thoughtSignature" to be sent back on
    # function calls. Echoing raw parts handles that. If the history came from
    # ANOTHER provider there is no signature; Google documents this dummy value
    # for exactly that case (transcripts imported from elsewhere).
    DUMMY_SIGNATURE = "skip_thought_signature_validator"

    def __init__(self, model=None):
        self.model = model or default_model("gemini")
        self.key = _key("GEMINI_API_KEY")

    def _wire(self, messages):
        out = []
        for m in messages:
            if m["role"] == "user":
                out.append({"role": "user", "parts": [{"text": m["text"]}]})
            elif m["role"] == "assistant":
                if self._mine(m):
                    parts = m["raw"]            # verbatim: carries thoughtSignature
                else:
                    parts = [{"text": m["text"]}] if m.get("text") else []
                    for i, c in enumerate(m.get("tool_calls", [])):
                        p = {"functionCall": {"name": c["name"], "args": c["args"]}}
                        if i == 0:
                            p["thoughtSignature"] = self.DUMMY_SIGNATURE
                        parts.append(p)
                out.append({"role": "model", "parts": parts or [{"text": "(no text)"}]})
            elif m["role"] == "tool":
                out.append({"role": "user", "parts": [
                    {"functionResponse": {"name": r["name"], "response": {"result": r["output"]}}}
                    for r in m["results"]]})
        return out

    def complete(self, system, messages, tools):
        body = {"contents": self._wire(messages)}
        if system:
            body["systemInstruction"] = {"parts": [{"text": system}]}
        if tools:
            body["tools"] = [{"functionDeclarations": [
                {"name": t["name"], "description": t["description"], "parameters": t["params"]}
                for t in tools]}]
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        r = _post(url, {"x-goog-api-key": self.key}, body)
        if not r.get("candidates"):                  # e.g. the prompt was blocked
            raise RuntimeError(f"gemini returned no candidates: {json.dumps(r)[:500]}")
        parts = r["candidates"][0].get("content", {}).get("parts", [])
        calls = []
        for p in parts:
            if "functionCall" in p:
                fc = p["functionCall"]
                calls.append({"id": fc.get("id") or _new_id(), "name": fc["name"],
                              "args": fc.get("args", {})})
        return {
            "role": "assistant", "provider": self.name, "model": self.model, "raw": parts,
            "text": "".join(p.get("text", "") for p in parts if not p.get("thought")),
            "tool_calls": calls,
            "input_tokens": r.get("usageMetadata", {}).get("promptTokenCount", 0),
            "output_tokens": r.get("usageMetadata", {}).get("candidatesTokenCount", 0),
        }


# ───────────────── Grok (xAI) and anything OpenAI-compatible ───────────────
class OpenAICompatible(_Brain):
    """Grok speaks the OpenAI Chat Completions dialect. So do OpenRouter,
    Ollama, vLLM, LM Studio... change base_url and key and they all work."""
    name = "grok"

    def __init__(self, model=None, base_url="https://api.x.ai/v1", key_env="XAI_API_KEY", name="grok"):
        self.name = name
        self.model = model or default_model(name)
        self.base_url = base_url.rstrip("/")
        self.key = _key(key_env)

    def _wire(self, system, messages):
        out = [{"role": "system", "content": system}] if system else []
        for m in messages:
            if m["role"] == "user":
                out.append({"role": "user", "content": m["text"]})
            elif m["role"] == "assistant":
                msg = {"role": "assistant", "content": m.get("text") or None}
                if self._mine(m):
                    msg["tool_calls"] = m["raw"]        # verbatim: keeps vendor extras (Gemini thought_signature)
                elif m.get("tool_calls"):
                    msg["tool_calls"] = [{"id": c["id"], "type": "function", "function": {
                        "name": c["name"], "arguments": json.dumps(c["args"])}}
                        for c in m["tool_calls"]]
                    if "googleapis.com" in self.base_url:   # history from another brain: Google's documented dummy
                        msg["tool_calls"][0]["extra_content"] = {"google": {"thought_signature": Gemini.DUMMY_SIGNATURE}}
                out.append(msg)
            elif m["role"] == "tool":          # one message PER result in this dialect
                for r in m["results"]:
                    out.append({"role": "tool", "tool_call_id": r["id"], "content": r["output"]})
        return out

    def complete(self, system, messages, tools):
        body = {"model": self.model, "messages": self._wire(system, messages)}
        if tools:
            body["tools"] = [{"type": "function", "function": {
                "name": t["name"], "description": t["description"], "parameters": t["params"]}}
                for t in tools]
        auth = {"authorization": f"Bearer {self.key}"} if self.key else {}
        r = _post(f"{self.base_url}/chat/completions", auth, body)
        if not r.get("choices"):
            raise RuntimeError(f"{self.name} returned no choices: {json.dumps(r)[:500]}")
        msg = r["choices"][0]["message"]
        calls = []
        for c in msg.get("tool_calls") or []:
            args = c["function"].get("arguments") or {}
            if isinstance(args, str):                # the spec says string; some local servers send an object
                try:
                    args = json.loads(args or "{}")
                except json.JSONDecodeError:
                    args = {"_unparseable": args}
            c.setdefault("id", _new_id())               # some local servers omit it; raw must match
            calls.append({"id": c["id"], "name": c["function"]["name"], "args": args})
        return {
            "role": "assistant", "provider": self.name, "model": self.model,
            "raw": msg.get("tool_calls") or None,    # echoed back to this same model only
            "text": msg.get("content") or "", "tool_calls": calls,
            "input_tokens": (r.get("usage") or {}).get("prompt_tokens", 0),
            "output_tokens": (r.get("usage") or {}).get("completion_tokens", 0),
        }


# ───────────────────────────── Mock (offline, scripted) ────────────────────
class Mock(_Brain):
    """Plays back scripted replies. Lets you test the harness with no API key,
    and makes the point that the loop does not care what the brain is."""
    name, model = "mock", "scripted"

    def __init__(self, script=None):
        self.script = list(script or [])
        self.calls = []                         # what the harness sent, for inspection

    def complete(self, system, messages, tools):
        self.calls.append({"system": system, "messages": [dict(m) for m in messages], "tools": tools})
        step = self.script.pop(0) if self.script else {"text": "(mock: script empty, stopping)"}
        if callable(step):
            step = step(system, messages, tools)
        return {"role": "assistant", "provider": self.name, "model": self.model, "raw": None,
                "text": step.get("text", ""), "output_tokens": 0,
                "tool_calls": [{"id": _new_id(), **c} for c in step.get("tool_calls", [])],
                "input_tokens": sum(len(json.dumps(m)) for m in messages) // 4}


def make_provider(spec, model=None):
    """spec: 'claude' | 'gemini' | 'grok' | 'openai:<model-id>' | 'ollama:<model>' | alias | 'mock'."""
    if spec.strip().lower() == "mock":
        return Mock()
    name, model, cfg = resolve(spec, model)
    if cfg["api"] == "gemini" and _via_proxy(cfg["key_env"]) and not os.environ.get(cfg["key_env"]):
        # a proxy can only add "Authorization: Bearer", which only Gemini's OpenAI-style door reads
        name, cfg = "gemini-oai", registry()[0]["gemini-oai"]
    if not model:
        raise ValueError(f"{name} has no default model. Use {name}:<model-id> or set {_env(name, '_MODEL')}.")
    if cfg["api"] == "anthropic":
        brain = Claude(model)
    elif cfg["api"] == "gemini":
        brain = Gemini(model)
    elif cfg["api"] == "openai":
        brain = OpenAICompatible(model, os.getenv(_env(name, "_BASE_URL")) or cfg["base_url"],
                                 cfg.get("key_env"), name)
    else:
        raise ValueError(f"provider {name!r} has unknown api {cfg['api']!r} (anthropic | gemini | openai)")
    brain.spec = spec.strip().lower()            # what the user typed, so the router can compare
    return brain


# ─────────────── outside the harness: ask(), ask_many(), chat() and a CLI ───────────────
def chat(spec, messages, system="", tools=None):
    """One model call. messages: a string, or [{"role": "user"|"assistant", "content": str}, ...].
    tools: [{"name", "description", "params": <JSON schema>}]. Returns a dict with
    text, tool_calls [{"id","name","args"}], input_tokens, output_tokens, provider, model."""
    if isinstance(messages, str):
        messages = [{"role": "user", "content": messages}]
    neutral = [m if ("text" in m or m.get("role") == "tool") else {"role": m["role"], "text": m.get("content") or ""}
               for m in messages]
    return make_provider(spec).complete(system, neutral, tools or [])


def ask(spec, prompt, system=""):
    """The one-liner: ask("grok", "...") -> the reply text."""
    return chat(spec, prompt, system)["text"]


def ask_many(specs, prompt, system=""):
    """Same prompt to several models at once. Returns {spec: text}; a failed model's value is the Exception."""
    from concurrent.futures import ThreadPoolExecutor
    specs = [s.strip() for s in (specs.split(",") if isinstance(specs, str) else specs) if s.strip()]
    with ThreadPoolExecutor(max(len(specs), 1)) as pool:
        futures = {s: pool.submit(ask, s, prompt, system) for s in specs}
    out = {}
    for s, f in futures.items():
        try:
            out[s] = f.result()
        except Exception as e:                       # one bad key must not sink the others
            out[s] = e
    return out


def install_skill(repo, name="other-models"):
    """Copy a skill into <repo>/.claude/skills/<name>/ so Claude Code sessions in that repo
    (cloud ones too) have it without installing a plugin. other-models is this file plus
    SKILL.md; harness is the whole harness (run this from the tinyharness checkout)."""
    import shutil
    here = Path(__file__).resolve()
    dest = Path(repo).expanduser().resolve() / ".claude" / "skills" / name
    if name == "harness":
        src = next((p for p in (here.parent / "plugins/harness/skills/harness", here.parent)
                    if (p / "SKILL.md").exists() and (p / "agent.py").exists()), None)
        if not src:
            raise FileNotFoundError("the harness skill is not next to this file: run the tinyharness checkout's providers.py")
        shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
        return dest
    if name != "other-models":
        raise ValueError(f"no skill named {name!r}: other-models or harness")
    skill = next((p for p in (here.with_name("SKILL.md"),
                              here.parent / "plugins/other-models/skills/other-models/SKILL.md")
                  if p.exists() and "name: other-models" in p.read_text()), None)
    if not skill:
        raise FileNotFoundError("SKILL.md not found next to this file")
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(here, dest / "llm.py")
    shutil.copyfile(skill, dest / "SKILL.md")
    return dest


def main(argv=None):
    import argparse, sys
    ap = argparse.ArgumentParser(prog="llm.py", formatter_class=argparse.RawDescriptionHelpFormatter,
                                 description="Ask any model from the shell.", epilog="""examples:
  llm.py grok "Explain RAFT in two sentences"
  llm.py grok,gemini,openai:<model-id> "Which is faster, X or Y?"   (in parallel)
  git diff | llm.py deepseek -s "Review this diff for bugs"
  llm.py --list                          providers, default models, key status
  llm.py --list --check                  also test each key (free models-list request)
  llm.py --timeout 900 gemini - < paper.md   wait up to 15 minutes (default 300 s, or LLM_TIMEOUT)
  llm.py --install-skill ~/code/myrepo   vendor the skill into another repo
  llm.py --install-skill ~/code/myrepo --skill harness   the whole harness, as a skill""")
    ap.add_argument("models", nargs="?", help="model spec, or a comma list: grok | gemini | openai:<model-id> | ollama:<model> | alias")
    ap.add_argument("prompt", nargs="*", help="the prompt; omit or '-' to read stdin")
    ap.add_argument("-s", "--system", default="", help="system prompt")
    ap.add_argument("--json", action="store_true", help="print {spec: text or {error}} as JSON")
    ap.add_argument("--timeout", type=float, metavar="SECONDS",
                    help="wait this long for each reply (default 300, or LLM_TIMEOUT)")
    ap.add_argument("--list", action="store_true", help="list providers and key status")
    ap.add_argument("--check", action="store_true", help="with --list: test each key with a free request")
    ap.add_argument("--install-skill", metavar="REPO", help="copy a skill into REPO/.claude/skills/")
    ap.add_argument("--skill", default="other-models", choices=["other-models", "harness"], help="with --install-skill: which one")
    # Flags may sit between the model spec and the prompt (`llm.py grok --json "..."`).
    # parse_args rejects that order when the two positionals use nargs '?' and '*'.
    a = ap.parse_intermixed_args(argv)
    if a.list or a.check:
        print(catalog(check=a.check)); return 0
    if a.install_skill:
        print(f"installed: {install_skill(a.install_skill, a.skill)}\ncommit it, and Claude Code sessions there can use it"); return 0
    if not a.models:
        ap.error("name a model (see --list)")
    prompt = " ".join(a.prompt)
    if prompt in ("", "-"):
        prompt = sys.stdin.read()
    results = ask_many(a.models, prompt, a.system)
    failed = any(isinstance(r, Exception) for r in results.values())
    if a.json:
        print(json.dumps({s: r if isinstance(r, str) else {"error": str(r)} for s, r in results.items()}, indent=2))
    elif len(results) == 1:
        (r,) = results.values()
        print(r if isinstance(r, str) else f"error: {r}", file=sys.stderr if failed else sys.stdout)
    else:
        for s, r in results.items():
            print(f"=== {s} ===\n{r if isinstance(r, str) else f'error: {r}'}\n")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
