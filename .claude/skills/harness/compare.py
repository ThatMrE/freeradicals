"""
compare.py  ·  The article's experiment, flipped.
Article: same model, four harnesses -> four different agents.
Here:    same harness, N models -> see what the BRAIN changes.

    python compare.py "Write fizzbuzz.py with tests, run the tests, fix failures."
    python compare.py --models claude,gemini,openai:<model-id>,ollama:<model> "same task"

With no --models it runs every provider whose API key is set. Each model gets
its own copy of ./sandbox (or --from DIR), under ./runs (or --out DIR), so they
cannot see each other's work.
"""
import argparse, re, shutil, time
from pathlib import Path

from agent import Agent
from providers import make_provider, ready


def main():
    ap = argparse.ArgumentParser(description="same task, same harness, different brains")
    ap.add_argument("--models", default="", help="comma list of model specs (see agent.py --list)")
    ap.add_argument("--from", dest="src", default="sandbox", help="folder each model starts from (default ./sandbox)")
    ap.add_argument("--out", default="runs", help="where each model's copy goes (default ./runs)")
    ap.add_argument("task", nargs="*")
    a = ap.parse_args()
    task = " ".join(a.task) or "Create hello.py that prints the 10th Fibonacci number, run it, report the output."
    specs = [s.strip() for s in a.models.split(",") if s.strip()] or ready() or ["claude", "gemini", "grok"]
    src = Path(a.src)
    src.mkdir(exist_ok=True)

    rows = []
    for spec in specs:
        run_dir = Path(a.out) / re.sub(r"[^\w.-]+", "_", spec)
        shutil.rmtree(run_dir, ignore_errors=True)
        shutil.copytree(src, run_dir)
        print(f"\n{'=' * 20} {spec} {'=' * 20}")
        try:
            agent = Agent(make_provider(spec), run_dir, session="compare", yolo=True)
            t0 = time.time()
            agent.run(task)
            replies = [m for m in agent.session.transcript() if m["role"] == "assistant"]
            rows.append((agent.provider.label, len(replies), sum(len(m.get("tool_calls", [])) for m in replies),
                         f"{time.time() - t0:.1f}s", sum(m.get("input_tokens", 0) for m in replies),
                         sum(m.get("output_tokens", 0) for m in replies)))
        except Exception as e:
            print(f"[{spec}] failed: {e}")
            rows.append((spec, "failed", "", "", "", ""))

    # tokens in = summed over every call, so a chatty loop pays for its context again each step
    print(f"\n{'model':<34}{'calls':>7}{'tools':>7}{'time':>9}{'tok in':>10}{'tok out':>9}")
    for r in rows:
        print(f"{r[0]:<34}{r[1]:>7}{r[2]:>7}{r[3]:>9}{r[4]:>10}{r[5]:>9}")


if __name__ == "__main__":
    main()
