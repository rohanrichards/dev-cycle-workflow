# dev-cycle

An autonomous **spec-to-PR** implementation workflow for [Claude Code](https://claude.com/claude-code). Hand it an approved spec; walk away; come back to a pushed, QA-ready feature branch with an opened PR — and a workflow that has **proven the result by actually using it**, not just by running tests.

It is a single self-contained [Workflow-tool](https://code.claude.com/docs/en/workflows) script (`dev-cycle.js`) that orchestrates dozens of subagents through an eight-phase pipeline, threading every review finding through an anchored ledger so later reviewers verify the chain instead of re-hunting.

> **Status:** v8. Distilled from a 12-run retrospective (~44M tokens, ~20h wall-clock across v3–v7) plus a survey of the public autonomous-coding-agent field. Every change in this version is grounded in observed run data — see [Design rationale](#design-rationale).

---

## What it does

Given an **approved** spec document, `dev-cycle`:

1. **Scouts** the repo — branch guard, learns conventions, discovers the project's *real* build/test/run commands (and persists them to a runbook).
2. **Plans** — writes a rich markdown plan plus a thin orchestration skeleton: tasks with dependencies and disjoint file ownership, shared contracts hoisted to one owning task, acceptance criteria tagged `task` or `qa`.
3. **Reviews the plan** — fresh-eyes critics → batch adjudication → one revision.
4. **Implements** — DAG-scheduled parallel tasks, each concurrent task in its own git worktree. Per task: TDD implement → spec-compliance review → code/test quality review → batch-verify findings → one fix cycle → recheck → serialized merge back.
5. **Integrates** — a mechanical gate (build / typecheck / lint / tests), then one holistic cross-file reviewer, a coordinated fixer, and a re-gate.
6. **Validates** — live e2e + soak runs that capture artifacts, then a demonstration reviewer that *opens the screenshots / junit* and judges correctness against the acceptance criteria.
7. **Prepares for QA** — re-verifies the punch list against current state, pushes, and opens a PR whose body **is** an honest punch list. **It never merges.**
8. **Watches CI** — a bounded post-PR watch, one root-cause autofix, and a re-watch. A red-CI handover becomes a punch item, not a surprise.

It returns `validated: true` **only when everything provable was proven** — otherwise it returns an honest, typed punch list.

---

## Requirements

- **Claude Code** with the multi-agent **Workflow** tool available (the `agent()` / `parallel()` / `pipeline()` orchestration engine).
- `git` and the **GitHub CLI (`gh`)**, authenticated — the workflow pushes a branch and opens a PR.
- A target repository that is a git repo with a remote.

> **This is a workflow, not a plugin.** Claude Code plugins cannot ship Workflow scripts (`workflows/` is not a recognized plugin component). Distribution is by file — see below.

---

## Install

Drop `dev-cycle.js` into a workflows directory Claude Code reads:

**User-wide** (available in every session):

```bash
# macOS / Linux
mkdir -p ~/.claude/workflows
cp dev-cycle.js ~/.claude/workflows/
```

```powershell
# Windows (PowerShell)
New-Item -ItemType Directory -Force ~/.claude/workflows | Out-Null
Copy-Item dev-cycle.js ~/.claude/workflows/
```

**Per-project** (committed to a repo, shared with your team):

```bash
mkdir -p .claude/workflows
cp /path/to/dev-cycle.js .claude/workflows/
git add .claude/workflows/dev-cycle.js && git commit -m "add dev-cycle workflow"
```

---

## Usage

From within the target repository, ask Claude Code to run it on your approved spec — it invokes the Workflow tool with the spec path as `args`:

```
Run the dev-cycle workflow on docs/specs/new-checkout-flow.md
```

The single argument is the path to the approved spec document (`args = "<path to spec>"` or `{ specPath: "<path>" }`).

Watch live progress with `/workflows`. On completion you get:

- a pushed feature branch and an **opened PR** (never merged),
- a structured result: `validated`, `openPunchList`, `environmentGaps`, `runbook`, `ci`,
- a per-project `.devcycle/runbook.json` committed on the branch (see below).

### Resuming a paused run

If a session rate-limit / cap is hit, the run **pauses loudly** rather than degrading into a half-finished PR. It prints a resume recipe — when the limit resets:

```
Workflow({ scriptPath: "<path to dev-cycle.js>", resumeFromRunId: "<the run id from the tool result>" })
```

Completed agents replay from cache; the run continues where it stopped.

---

## When to use it (and when not to)

`dev-cycle` costs a **multiple of inline development (~3–4× tokens)**. That premium buys autonomy plus proof-by-use, so it pays off only at the right scope.

**Use it when:**

- the spec is brainstormed and **approved** — it builds the spec faithfully; it does not question it;
- the work is **multi-task** (~3+ tasks across multiple files) that decomposes into mostly-disjoint file ownership;
- there is **observable runtime behaviour to prove** (UI, game, service) — the Validate phase is the best ROI in the run;
- you want the "walk away, come back to a QA-ready branch" experience.

**Don't use it for:**

- single-file changes or bugfixes (do those inline);
- vague or unapproved specs (brainstorm first);
- work you'll steer interactively (use a review-checkpointed approach — cheaper);
- pure library glue with no runtime behaviour to demonstrate.

---

## The runbook

On first run against a repo, `dev-cycle` discovers the real validation commands and writes them to `.devcycle/runbook.json` in the target repo, alongside a typed list of **known gaps** — things this environment/project permanently cannot prove (e.g. "no linter configured", "headless runtime renders nothing", "needs a human feel-judgement").

Later runs **spot-verify and reuse** the runbook (cheaper scouting/validation) rather than rediscovering the same facts and re-reporting them as noise. Every run **surfaces** the runbook delta back to you and in the PR body — a stale claim gets *challenged*, never silently trusted.

> **Caller responsibility:** surface the returned `runbook.changes` and any `needs-fix` gaps to a human every run.

---

## Design rationale

Every v8 change is traceable to a specific failure observed across the v3–v7 runs:

| Change | Grounded in |
| --- | --- |
| **Persistent runbook**, surfaced every run | `validated:true` returned in 0/12 runs — mostly permanent environmental punch-noise rediscovered every run ("no lint configured" appeared in *every* v7 punch list); one run baked in a *false* "cannot capture screenshots" fact. |
| **Typed gaps** (behavioural / environmental / human-only) — accepted gaps no longer block | The old bar conflated "code unproven" with "environment can't prove" and "needs a human". `validated:true` now means *everything provable was proven*. |
| **Instrument calibration** in Validate | A demonstration reviewer once judged headless placeholder pixels as evidence. Validators now confirm the instrument produces real signal before trusting a reading. |
| **Resilient agent wrapper** (`ragent`): retry once, pause on a 3-null streak | Two v7 runs were gutted by session rate limits — one lost its last 6 agents and degraded into a half-finished PR. Now nulls get one cache-busting live retry; a death-streak pauses with a resume recipe. |
| **Per-task effort tiers** | Implement is 55–75% of every run's cost. Small tasks (≤2 files, ≤3 ACs, no owned contract) get one combined review pass instead of two loops. Parallelism was deliberately *not* widened — measured ~1.6× is near the practical ceiling; shorten the chain instead. |
| **Bounded CI watch** + one autofix + re-watch | The field-standard tail (Jules / Devin Autofix). Never hand over a red-CI branch. |
| **Prompt hygiene** | Reviewers false-negative most on "must not" constraints (explicit negative-constraint enumeration); batch judges show >10% positional bias (order-independence instructions). |

---

## License

MIT — see [LICENSE](LICENSE).
