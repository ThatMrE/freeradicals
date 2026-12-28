---
name: harness
description: Hand a whole coding task to another model (Grok, Gemini, OpenAI, DeepSeek, Mistral, Groq, OpenRouter, local Ollama, or Claude through the API) running in the tinyharness agent loop, where it reads files, edits them and runs commands on its own. Also runs one task on several models side by side, or opens the harness web UI. Use when the user wants another model to do or attempt a task (not only answer a prompt), wants to see how models differ on the same task, or asks for the harness. For a single prompt to another model, use the other-models skill instead.
argument-hint: "[model or models] [task]"
---

# Harness

This folder holds tinyharness: an agent loop (`agent.py`) that gives any model the same
tools (read, write, edit, grep, glob, bash, delegate to a read-only subagent), plus
`compare.py` and `webui.py`. Standard library only. Run it with `python3 <base dir>/agent.py`.

Models are named by **spec**: `grok`, `gemini`, `deepseek`, `mistral`, `claude`,
`openai:<model-id>`, `openrouter:<model-id>`, `groq:<model-id>`, `ollama:<model>`.
`python3 <base dir>/agent.py --list --check` shows which keys work. In a Claude Code
cloud session keys come from the network proxy; Anthropic's key cannot, so `claude`
needs `ANTHROPIC_API_KEY` set in the environment.

## Read what the user asked for

The arguments are an optional model spec (or a comma list) and the task. With no model,
use the first that `--list --check` shows as working, and say which one you picked.
With no task, ask for one.

## Never point the harness at the user's real checkout

The model is a third party: what it reads is sent to its provider, and with `--yolo` it
runs any shell command it likes. So:

1. Make a throwaway copy that holds only committed files, which leaves out `.env`,
   keys and other ignored files:
   ```bash
   W=$(mktemp -d)/work && mkdir -p "$W" && git -C <repo> archive HEAD | tar -x -C "$W"
   ```
   Outside a git repo, copy only the files the task needs. Never copy a file that holds
   secrets, and do not send a private repository's code unless the user asked for that
   repository to be used.
2. Run the task there:
   ```bash
   cd "$W" && git init -q && git add -A && git commit -qm base   # so the result is a diff
   LLM_TIMEOUT=900 python3 <base dir>/agent.py --provider grok --workdir "$W" --yolo -p "<task>"
   ```
   Run it in the background (it can take many minutes). Without `--yolo` it may not run
   commands at all: with no terminal it answers no to each one, and the model carries on.
   `--mode plan` makes it read only, writing just `plan.md`: use that when the user wants
   a plan or a review, not changes.
3. Show the user what it did: `git -C "$W" diff --stat`, then the diff or the files.
   Check its claims yourself (run the tests it says pass). Nothing reaches their repo
   until they say so; then apply the diff with `git apply` and review it like your own.

## Several models on one task

```bash
python3 <base dir>/compare.py --models grok,gemini --from "$W" --out "$(mktemp -d)" "<task>"
```

Each model works in its own copy, with commands allowed. The table at the end gives
calls, tool calls, time and tokens per model. Compare the copies' results, not only the
table: say which model got it right, and how you checked.

## Web UI

`python3 <base dir>/webui.py --workdir "$W"` serves http://127.0.0.1:8765, with a model
picker, side-by-side compare and Allow/Deny buttons for commands. It listens on localhost
only, so it is for a session on the user's own computer; a cloud session has no browser
the user can reach. Run it in the background and tell them the address.

## Rules

- Say which model did the work, and report its failures (missing key, timeout, quota) as
  they are; never fill in for a model that failed.
- Its output is a draft from another model: verify before you present it as working.
- Leave the throwaway copy alone after you report, unless the user asks for it gone.
