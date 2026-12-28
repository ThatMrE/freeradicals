---
name: other-models
description: Call other LLMs (Grok, Gemini, OpenAI GPT, DeepSeek, Mistral, Groq, OpenRouter, local Ollama, or Claude through the API) from the shell or from the user's code, using one stdlib-only Python file. Use when the user wants a second opinion from another model, wants to compare several models on the same prompt, or wants their project to call a non-Claude model.
---

# Other models

`llm.py`, in this skill's base directory, is one Python file with no dependencies.
Every model is named by a **spec**:

| Spec | Means |
|---|---|
| `grok`, `gemini`, `deepseek`, `mistral`, `claude` | that provider's default model |
| `openai:<model-id>`, `openrouter:<model-id>`, `groq:<model-id>` | these have no default: name the model |
| `ollama:<model>` | a local model, no key (`ollama:llama3.2:3b` works: only the first colon splits) |
| `gemini-oai` | Gemini through Google's OpenAI-compatible endpoint (Bearer key) |

Run `python3 <base dir>/llm.py --list` first when unsure: it prints every provider,
its default model, and whether its key is set. In a cloud session a key can sit in the
network proxy, which `--list` cannot see, so it says "via proxy, if saved". Add `--check`
to find out: it sends each provider one free models-list request (no tokens) and reports
"key accepted" or "no key saved in the proxy". "Key accepted" does not prove the account
has credits.

## Shell: second opinions and comparisons

```bash
python3 <base dir>/llm.py grok "Is this regex safe against catastrophic backtracking: ^(a+)+$"
python3 <base dir>/llm.py grok,gemini,openai:<model-id> "Same prompt to three models, in parallel"
git diff | python3 <base dir>/llm.py deepseek -s "Review this diff. Bugs only." -
python3 <base dir>/llm.py grok --json "..."      # {spec: text} or {spec: {"error": ...}}
```

Exit code is 1 if any model failed; the error says why (missing key, unknown model, quota).

Each reply gets 300 seconds. Gemini can need longer on a long, think-heavy prompt (a
paper to referee, a big diff): pass `--timeout 900`, or set `LLM_TIMEOUT=900`. A timeout
is not retried, since a retry starts the model's thinking over.

## In the user's code

Copy the file into their project; do not import it from this skill folder, which is not
part of their repository:

```bash
cp <base dir>/llm.py <project>/llm.py
```

```python
from llm import ask, ask_many, chat
text = ask("grok", "Summarize this in one line: ...", system="Be terse.")
answers = ask_many(["grok", "gemini"], "...")        # {spec: text or Exception}
reply = chat("openai:<model-id>", [{"role": "user", "content": "..."}],
             tools=[{"name": "lookup", "description": "...", "params": {"type": "object", "properties": {}}}])
reply["text"], reply["tool_calls"], reply["input_tokens"], reply["output_tokens"]
```

To give another repo this skill for every Claude Code session there, cloud ones included:
`python3 <base dir>/llm.py --install-skill <repo path>` then commit `.claude/skills/other-models/`.

## Keys

| Provider | Variable |
|---|---|
| claude | `ANTHROPIC_API_KEY` |
| gemini, gemini-oai | `GEMINI_API_KEY` |
| grok | `XAI_API_KEY` |
| openai | `OPENAI_API_KEY` |
| openrouter, deepseek, mistral, groq | `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY` |

`<NAME>_MODEL` overrides a default model, `<NAME>_BASE_URL` an endpoint. Extra endpoints
and aliases go in a `models.json` next to `llm.py` (or at `TINYHARNESS_MODELS`).

In Claude Code cloud sessions, keys saved as network secrets live in the proxy, not in
variables. `llm.py` sees `CLAUDE_CODE_REMOTE=true` and handles it: a missing key becomes a
placeholder the proxy replaces, and `gemini` routes through `gemini-oai`. A 401 that says
"no key reached this host" means no secret is saved for that provider. `KEYS_VIA_PROXY=1`
or `0` forces this on or off elsewhere. Claude is the exception: its key must be a real
`ANTHROPIC_API_KEY` variable.

## Rules

- Say which model answered (the spec and model id) and keep its answer separate from
  your own view. A second opinion is attributed, not blended in.
- The prompt leaves for a third-party provider. Do not send secrets, `.env` contents or
  private data in it unless the user asked for exactly that.
- A 429 about quota, credits or billing is an account limit: report it, do not retry in a loop.
- Do not guess model IDs for providers with no default. Run `--list`, or ask the user, or
  list the provider's models (for OpenAI-style APIs: `GET <base_url>/models`).
