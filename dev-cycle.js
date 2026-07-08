// v8 — grounded in a 12-run retrospective (v3-v7, ~44M tokens, ~20h wall) plus a survey of the
// public autonomous-coding-agent field (Jules, Devin, SWE-agent, and the pairwise-judging literature).
// Changes vs v7, each grounded in run data:
// - RUNBOOK (.devcycle/runbook.json in the target repo): validated:true was returned in 0/12 runs,
//   mostly on permanent environmental punch noise rediscovered every run ("no lint configured"
//   appeared in EVERY v7 punch list). Discovery now persists/spot-verifies it and the run SURFACES
//   every change + needs-fix gap to the caller and PR — never silently trusted (a prior run baked
//   in "cannot capture screenshots" which was simply false).
// - TYPED GAPS: behavioural|environmental|human-only; accepted runbook gaps report separately and
//   no longer block validated:true — the bar now means "everything provable was proven".
// - INSTRUMENT RULE: a demonstration reviewer judged headless placeholder pixels as evidence;
//   validators now verify the instrument produces real signal before trusting readings.
// - ragent WRAPPER: two v7 runs were gutted by session rate limits (one lost its last 6 agents and
//   degraded into a half-finished PR); nulls now get one cache-busting live retry and a 3-null
//   streak PAUSES the run with a resumeFromRunId recipe instead of degrading.
// - EFFORT TIERS: implement is 55-75% of every run; small tasks (<=2 files, <=3 ACs, no owned
//   contract) get ONE combined review pass instead of two loops. Parallelism deliberately NOT
//   widened (field consensus: partition writes, don't parallelize them harder; measured 1.6x is at
//   the practical ceiling — shorten the chain instead).
// - CI WATCH: post-PR bounded watch + one root-cause autofix + re-watch (the Jules/Devin-Autofix
//   pattern); a red-CI handover is a punch item, not a surprise.
// - PROMPT HYGIENE: explicit negative-constraint enumeration in spec reviews (critics statistically
//   miss "must not"s), order-independence instructions for batch judges (>10% positional bias in
//   published pairwise judging), commit-suppression rules rephrased positively.
export const meta = {
  name: 'dev-cycle',
  description: 'Autonomous spec-to-PR implementation workflow: takes an approved spec and hands back a pushed, QA-ready feature branch with an opened PR, having PROVEN the result by actually using it. Pipeline: scout (branch guard, repo conventions, discovery of the project\'s real build/test/run commands) -> plan (a rich markdown plan document + a thin orchestration skeleton: tasks with deps and disjoint file ownership, shared contracts hoisted to one owning task, acceptance criteria tagged task|qa) -> plan review (fresh-eyes critics -> batch adjudication -> one revise) -> implement (DAG-scheduled parallel tasks, each potentially-concurrent task in its own git worktree; per task: TDD implement -> spec-compliance review -> code/test quality review -> batch-verify findings -> one fix cycle -> batch recheck -> serialized merge back) -> integrate (mechanical gate build/typecheck/lint/tests first, then one holistic cross-file reviewer, a coordinated fixer that also gets the gate failures, re-gate) -> validate (live e2e + soak runs capturing artifacts, then a demonstration reviewer that opens the screenshots/junit and judges correctness against the acceptance criteria) -> prepare-qa (re-verifies the punch list against current state, satisfies qa-phase criteria, pushes and opens the PR with the QA report as body; NEVER merges). A review ledger threads every finding\'s lifecycle (open/fixed/refuted/routed/advisory) through all later reviewers so they verify the chain instead of re-hunting. Returns validated:true only when everything was demonstrably proven, else an honest punch list. args = "<path to approved spec doc>" or {specPath}. v8: maintains a persistent per-project runbook (.devcycle/runbook.json) of validation commands + known environment gaps — returned as runbook{knownGaps,changes}; THE CALLER MUST SURFACE runbook changes and needs-fix gaps to the human every run. Typed gaps (behavioural/environmental/human-only) make validated:true achievable: accepted environmental gaps report in environmentGaps instead of blocking. After the PR opens, a bounded CI-watch fixes a red build once and re-watches. On a rate-limit death streak the run PAUSES with a resume recipe (resumeFromRunId) instead of degrading.',
  whenToUse: 'Use when a spec is brainstormed and APPROVED with the human (it builds the spec faithfully — it does not question it) and the work is big enough to amortize the orchestration: multi-task scope (~3+ tasks across multiple files) that decomposes into mostly-disjoint file ownership, ideally with observable runtime behaviour to prove (UI, game, service — the Validate phase is the best ROI in the run). The fit is "walk away, come back to a QA-ready branch": it implements autonomously in parallel worktrees, reviews/fixes against an anchored findings ledger, proves the result by ACTUALLY USING IT (gate, e2e, soak, screenshots, demonstration), then pushes and opens a PR whose body is an honest punch list of anything unproven. It costs a multiple of inline development (~3-4x tokens) — that premium buys autonomy + proof-by-use, so do NOT use it for: single-file changes or bugfixes (do those inline), vague/unapproved specs (brainstorm first), work the human will steer interactively (superpowers:subagent-driven-development is cheaper with review checkpoints), or pure library glue with no runtime behaviour to demonstrate. First run on a new repo pays full discovery; later runs reuse the runbook (cheaper scout/validate) — review its surfaced changes each run.',
  phases: [
    { title: 'Scout' },
    { title: 'Plan' },
    { title: 'Plan review' },
    { title: 'Implement' },
    { title: 'Integrate' },
    { title: 'Validate' },
    { title: 'Prepare for QA' },
    { title: 'CI watch' },
  ],
}

// Caps are policy, not just runaway backstops. v7: MAX_TASK_FIX=1 — in the v6 catch-rig run every
// finding that ever resolved did so at cycle 0 (12/12); cycles 1-2 resolved nothing and both
// non-converging findings were structurally unfixable (wrong ownership / QA-phase AC). One real
// attempt, then the punch list tells the truth.
const MAX_TASK_FIX = 1
const MAX_HOLISTIC_FIX = 2  // holistic fixer has global view + gate feedback; allow one retry
const LOW_BUDGET = 40_000   // below this remaining-token floor, optional fix cycles degrade to punch-list entries

// Model tiering (unchanged from v6 — kept stable so the v7 cost comparison isn't confounded).
// LIGHT = bounded analytical/mechanical work; HEAVY pinned for plan revise/implement/fix/e2e/soak/
// demonstrate. EXCEPTION: the plan AUTHOR omits model and inherits the session model.
const REVIEW_MODEL = 'sonnet'
const HEAVY_MODEL = 'opus'

const SPEC_PATH = typeof args === 'string' ? args : (args && args.specPath)
if (!SPEC_PATH) throw new Error('dev-cycle requires args = "<path to approved spec doc>"')

const NOTE = `Spec: "${SPEC_PATH}". ` +
  `Keep all StructuredOutput free-text terse — the payload has a small size ceiling.`

// Deterministic worktree namespace derived from the spec path (Date.now/Math.random are
// unavailable in workflow scripts — determinism also makes resume re-target the same paths).
const WT_SLUG = SPEC_PATH.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-48)

const lowBudget = () => budget.total && budget.remaining() < LOW_BUDGET

// ---- commit serialization: concurrent `git commit`s race on the index lock ----
// land (merge), shared-tree commits, and the holistic commit ride the same chain — they all touch
// .git state in the main repo. (v7: worktree ADD moved into the implementer with a retry-once rule;
// adds take only brief locks and a transient failure falls back to the shared tree.)
let _commitChain = Promise.resolve()
function serialize(thunk) {
  const p = _commitChain.then(thunk, thunk)
  _commitChain = p.then(() => {}, () => {})
  return p
}

// ---- v8: resilient agent wrapper ----
// agent() returns null when a subagent dies on a terminal API error (rate limit / session cap) or
// is skipped. The v7 challenge-minigames run lost its last 6 agents to a session cap and silently
// degraded into a half-finished PR. Policy: one live re-attempt per null (the suffix also busts the
// journal cache, so resuming a paused run re-runs the calls that died instead of replaying null);
// 3 consecutive dead calls = the provider is down -> PAUSE the run with a resume recipe instead of
// degrading. Resume: Workflow({scriptPath, resumeFromRunId: <this run's id from the tool result>}).
class PauseError extends Error {}
let _nullStreak = 0
const PAUSE_MSG =
  'RUN PAUSED: 3 consecutive agent calls returned no result — the rate-limit/session-cap signature. ' +
  'Nothing is lost. When the limit resets, resume with Workflow({scriptPath, resumeFromRunId}) using ' +
  'THIS run\'s id from the tool result; completed agents replay from cache and the run continues here.'
async function ragent(prompt, opts) {
  if (_nullStreak >= 3) throw new PauseError(PAUSE_MSG)
  let r = await agent(prompt, opts)
  if (r === null || r === undefined) {
    r = await agent(prompt + '\n[re-attempt: the prior try returned no result]', opts)
  }
  if (r === null || r === undefined) {
    _nullStreak++
    if (_nullStreak >= 3) throw new PauseError(PAUSE_MSG)
  } else {
    _nullStreak = 0
  }
  return r
}

// ===================== schemas =====================
const SCOUT_SCHEMA = {
  type: 'object',
  properties: {
    branch: { type: 'string', description: 'the branch the run will commit to (after any creation)' },
    branchCreated: { type: 'boolean' },
    onProtectedBranch: { type: 'boolean', description: 'true ONLY if still on main/master after attempting to create a feature branch' },
    conventions: { type: 'string', description: 'terse repo conventions a reviewer/implementer must know (from CLAUDE.md etc.)' },
    dirtyFiles: { type: 'array', items: { type: 'string' }, description: 'pre-existing uncommitted files (repo-relative)' },
    notes: { type: 'string' },
  },
  required: ['branch', 'branchCreated', 'onProtectedBranch', 'conventions', 'dirtyFiles'],
}

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    overview: { type: 'string', description: 'one terse sentence' },
    planDocPath: { type: 'string', description: 'repo-relative path to the rich markdown plan document this agent wrote/updated (writing-plans quality; the source of truth for detail)' },
    acceptanceCriteria: {
      type: 'array',
      description: 'EVERY testable requirement/acceptance criterion in the spec, each mapped to the task that satisfies it. This is the CLOSED checklist spec-coverage is judged against — so "did we miss a requirement?" is a finite check, not an open-ended re-scan.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          text: { type: 'string', description: 'the requirement, terse' },
          taskId: { type: 'string', description: 'task that satisfies it (for phase:"qa" criteria use "QA")' },
          phase: { type: 'string', enum: ['task', 'qa'], description: 'task = satisfiable by implementation code/tests and provable before the PR exists. qa = only satisfiable by the run\'s final QA step (PR body content, push state, checklist insertion) — these NEVER gate tasks or validation; the v6 run burned 3 fix cycles + a gate failure on a PR-body AC judged before the PR existed.' },
        },
        required: ['id', 'text', 'taskId', 'phase'],
      },
    },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          description: { type: 'string', description: 'ONE terse line; detail lives in the plan document' },
          deps: { type: 'array', items: { type: 'string' } },
          ownsFiles: { type: 'array', items: { type: 'string' }, description: 'every file this task creates/edits, repo-relative; MUST be disjoint from parallel siblings' },
          size: { type: 'string', enum: ['small', 'standard'], description: 'small ONLY when the task owns <=2 files AND has <=3 task-phase ACs AND owns no shared contract; small tasks get a lighter (single-pass) review pipeline' },
        },
        required: ['id', 'description', 'deps', 'ownsFiles'],
      },
    },
    sharedContracts: {
      type: 'array',
      description: 'every value/symbol/artifact that >=2 tasks must agree on (constants, ids, interface names, shared files). HOIST RULE: each is OWNED by ONE foundational task (runs first, no deps); all consumers DEPEND ON it and use it, never re-own or re-literal it.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'short name, e.g. "inactive-user-oid"' },
          value: { type: 'string', description: 'the canonical value/signature all parties must use' },
          owner: { type: 'string', description: 'the foundational task that defines it (consumers must dep on it)' },
          consumers: { type: 'array', items: { type: 'string' }, description: 'task ids that must match it (and dep on the owner)' },
        },
        required: ['id', 'value', 'owner', 'consumers'],
      },
    },
  },
  required: ['overview', 'planDocPath', 'acceptanceCriteria', 'tasks', 'sharedContracts'],
}

const CRITIQUE_SCHEMA = {
  type: 'object',
  properties: {
    lens: { type: 'string' },
    blockingFindings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { title: { type: 'string' }, problem: { type: 'string' }, fix: { type: 'string', description: 'concrete change to the PLAN' } },
        required: ['title', 'problem', 'fix'],
      },
    },
  },
  required: ['lens', 'blockingFindings'],
}

// v7: worktree lifecycle folded into the implementer (one less ~22K spawn per isolated task).
const IMPL_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    taskId: { type: 'string' },
    status: { type: 'string', enum: ['done', 'done_with_concerns', 'needs_context', 'blocked'] },
    worktreePath: { type: 'string', description: 'ABSOLUTE path of the worktree this task worked in ("" if it worked in the shared/main checkout)' },
    taskBranch: { type: 'string', description: 'the task branch the worktree is on, e.g. task/T2 ("" if shared tree)' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    testOutcome: { type: 'string', description: 'green / red / not-runnable-here + one-line reason' },
    notes: { type: 'string', description: 'terse self-review + any concern/blocker' },
  },
  required: ['taskId', 'status', 'worktreePath', 'taskBranch', 'filesChanged', 'testOutcome'],
}

// v7: fixTarget is the routing key — the v6 run burned 3 doomed fix cycles because a reviewer put
// the SYMPTOM file in `file` while the FIX lived in a file the task did not own.
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    lens: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['blocking', 'minor', 'positive'] },
          file: { type: 'string', description: 'repo-relative file where the problem is OBSERVED' },
          fixTarget: { type: 'string', description: 'repo-relative file the FIX must EDIT (may differ from `file` — be precise; this routes the finding to a fixer that is allowed to edit it)' },
          location: { type: 'string', description: 'file:line' },
          problem: { type: 'string' },
          evidence: { type: 'string', description: 'short snippet proving it (<=2 lines), required for blocking' },
          fix: { type: 'string' },
        },
        required: ['title', 'severity', 'file', 'fixTarget', 'problem', 'fix'],
      },
    },
  },
  required: ['lens', 'findings'],
}

// v7: ONE batch verifier per review round instead of one agent per finding. The v6 run spent 589K
// across 19 single-finding validators (each paying the ~21K spawn floor to read the same task's
// files) to kill 4 findings — the batch-adjudication lesson v6 applied to plans, applied to code.
const BATCH_VERDICTS_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer', description: 'index of the finding in the input list' },
          verdict: { type: 'string', enum: ['confirmed', 'plausible', 'refuted'] },
          proof: { type: 'string', description: 'exact source lines (file:line) supporting the verdict' },
          corrected: { type: 'string', description: 'if the finding is real but misstated, the accurate version ("" otherwise)' },
          fixTarget: { type: 'string', description: 'if the finding\'s fixTarget is wrong, the file the fix must ACTUALLY edit ("" if the original is correct)' },
        },
        required: ['index', 'verdict', 'proof'],
      },
    },
  },
  required: ['verdicts'],
}

// Plan adjudication is a BINARY precision gate (no 'plausible' — a hedging adjudicator would let
// nitpicks through to the revise). ONE batch adjudicator for ALL findings (v6 win, kept).
const PLAN_VERDICTS_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer', description: 'index of the finding in the input list' },
          verdict: { type: 'string', enum: ['confirmed', 'refuted'] },
          proof: { type: 'string', description: 'exact plan-document/skeleton reference supporting the verdict' },
        },
        required: ['index', 'verdict', 'proof'],
      },
    },
  },
  required: ['verdicts'],
}

// Demonstration findings are artifact/behaviour-shaped — no required repo file (forcing one made
// the model fabricate paths that polluted the punch list).
const DEMO_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['blocking', 'minor', 'positive'] },
          criterionId: { type: 'string', description: 'the acceptance-criterion id this concerns, if any' },
          artifact: { type: 'string', description: 'artifact path the evidence cites, if any' },
          problem: { type: 'string' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['title', 'severity', 'problem', 'evidence', 'fix'],
      },
    },
  },
  required: ['findings'],
}

// v7: ONE batch recheck agent per fix round (was one ~23K agent per finding; v6 spent ~412K on 17).
const BATCH_RECHECK_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer', description: 'index of the finding in the input list' },
          resolved: { type: 'boolean' },
          evidence: { type: 'string', description: 'quote the fixed line(s), or state exactly what is still wrong' },
          regression: { type: 'string', description: 'if the fix introduced an obvious new defect in the lines it touched, describe it; else ""' },
        },
        required: ['index', 'resolved', 'evidence'],
      },
    },
  },
  required: ['results'],
}

const VPLAN_SCHEMA = {
  type: 'object',
  properties: {
    build: { type: 'string', description: 'command to build the project (or "" if none)' },
    typecheck: { type: 'string' },
    lint: { type: 'string' },
    unitTest: { type: 'string', description: 'command to run the relevant unit/integration tests' },
    runApp: { type: 'string', description: 'command to start the app/stack' },
    seed: { type: 'string', description: 'command/steps to seed data the e2e needs (or "")' },
    e2e: { type: 'string', description: 'command to run end-to-end/UI tests that capture artifacts (or "")' },
    soak: { type: 'string', description: 'how to run the app/process and observe RUNTIME invariants over time (resource/handle/connection counts steady, no leaked subscriptions/listeners, repeated transitions clean) — the bug-class unit tests miss. "" only if there is genuinely no running process/UI.' },
    visual: { type: 'string', description: 'how to capture VISUAL/tooling artifacts a human-equivalent would judge (screenshots, rendered frames, UI snapshots, captured tool output) and where they land. "" only if there is genuinely no observable output.' },
    artifactsDir: { type: 'string', description: 'repo-relative dir where test artifacts (junit, screenshots, traces) land' },
    envSetup: { type: 'string', description: 'exact shell line(s) that must precede the commands — documented env vars WITH their documented values (from CLAUDE.md/README, e.g. "$env:GODOT_BIN = \\"C:\\\\...\\"") — "" if none' },
    notes: { type: 'string', description: 'anything a runner must know (env vars, credentials, ports)' },
    knownGaps: {
      type: 'array',
      description: 'the runbook\'s persistent list of validation gaps this ENVIRONMENT/PROJECT has (NOT this change): each verified or challenged THIS run',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'stable kebab-case id, e.g. "no-lint-configured"' },
          what: { type: 'string' },
          why: { type: 'string' },
          class: { type: 'string', enum: ['environmental', 'human-only'], description: 'environmental = this environment cannot prove it; human-only = requires a human at the keyboard' },
          status: { type: 'string', enum: ['accepted', 'needs-fix'], description: 'accepted = the human has seen it and accepts it as permanent; needs-fix = new or challenged this run — the human must rule on it' },
        },
        required: ['id', 'what', 'why', 'class', 'status'],
      },
    },
    runbookChanges: {
      type: 'array', items: { type: 'string' },
      description: 'human-readable list of every runbook entry added/updated/challenged THIS run (empty = runbook was present, fresh, and fully verified)',
    },
  },
  required: ['build', 'typecheck', 'lint', 'unitTest', 'runApp', 'seed', 'e2e', 'soak', 'visual', 'artifactsDir', 'envSetup', 'knownGaps', 'runbookChanges'],
}

const COMMAND_RESULTS = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      ran: { type: 'boolean' },
      passed: { type: 'boolean' },
      artifact: { type: 'string', description: 'path to captured output/junit/screenshot, if any' },
      evidence: { type: 'string', description: 'short real output excerpt or the exact reason it could not run' },
    },
    required: ['name', 'ran', 'passed', 'evidence'],
  },
}
const GAPS = {
  type: 'array',
  description: 'things that could NOT be validated and why. Gaps matching an ACCEPTED runbook known-gap are reported separately; all other gaps BLOCK validated:true.',
  items: {
    type: 'object',
    properties: {
      what: { type: 'string' },
      why: { type: 'string' },
      class: { type: 'string', enum: ['behavioural', 'environmental', 'human-only'], description: 'behavioural = the built thing may be wrong/unproven; environmental = this environment cannot prove it; human-only = requires a human' },
      knownGapId: { type: 'string', description: 'the runbook known-gap id this matches ("" if none)' },
    },
    required: ['what', 'why', 'class'],
  },
}
const VGATE_SCHEMA = { type: 'object', properties: { commands: COMMAND_RESULTS, gaps: GAPS }, required: ['commands', 'gaps'] }
const VE2E_SCHEMA = { type: 'object', properties: { commands: COMMAND_RESULTS, gaps: GAPS }, required: ['commands', 'gaps'] }
const VSOAK_SCHEMA = {
  type: 'object',
  properties: {
    soakObservations: {
      type: 'array',
      description: 'runtime invariants checked while the thing actually ran over time (and whether they held)',
      items: { type: 'object', properties: { invariant: { type: 'string' }, held: { type: 'boolean' }, evidence: { type: 'string' } }, required: ['invariant', 'held', 'evidence'] },
    },
    gaps: GAPS,
  },
  required: ['soakObservations', 'gaps'],
}

const LAND_SCHEMA = {
  type: 'object',
  properties: {
    committed: { type: 'boolean', description: 'true if a commit was created in the worktree (false if nothing to commit)' },
    merged: { type: 'boolean', description: 'true if the task branch merged cleanly into the feature branch' },
    commitHash: { type: 'string', description: 'merged commit hash ("" if none)' },
    conflict: { type: 'boolean', description: 'true if the merge hit conflicts (ownership violation) and was aborted' },
    conflictFiles: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
  required: ['committed', 'merged', 'conflict'],
}

// v8: post-PR CI watch (bounded). The run's last act: observe the REAL CI on the opened PR,
// fix ONCE if red, re-watch once. Never merges.
const CI_SCHEMA = {
  type: 'object',
  properties: {
    checksConfigured: { type: 'boolean', description: 'false if the repo has no CI checks for this PR' },
    allPassed: { type: 'boolean' },
    failures: {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' }, excerpt: { type: 'string', description: 'the ACTUAL failing test/step from the job log, terse' } }, required: ['name', 'excerpt'] },
    },
    evidence: { type: 'string', description: 'real gh output excerpt (status snapshot)' },
  },
  required: ['checksConfigured', 'allPassed', 'failures', 'evidence'],
}

// ===================== shared prompt fragments =====================
// 3-state verdict ladder (recall-biased: the finder surfaces, the verifier filters — and
// "plausible" survives).
const VERDICT_LADDER =
  `Verdicts:\n` +
  `- confirmed — you can name the inputs/state that trigger it and the wrong outcome. Quote the line.\n` +
  `- plausible — the mechanism is real but the trigger is uncertain (timing, env, config). Realistic rare-paths COUNT (error handler, cold cache, missing optional field, races, falsy-zero, boundary off-by-one) — do NOT refute these as "speculative".\n` +
  `- refuted — ONLY when constructible from the code: factually wrong (quote the actual line), provably impossible (type/constant/invariant — show it), already guarded (cite the guard), or pure style with no observable effect.\n` +
  `confirmed and plausible survive; only refuted dies.`

// v7: blocking recall stays unlimited (every lens in the v6 run found unique real blockers), but
// minors are capped at the source — v6 reviewers produced 87 minors and 47 were dropped at the
// advisory cap, paid for and discarded.
const RECALL_RULE =
  `RECALL RULE: surface EVERY finding with a nameable failure scenario — do not self-filter half-believed candidates; ` +
  `a verifier adjudicates blocking findings next, and minor findings flow to the QA advisory list. ` +
  `Assign severity honestly: blocking = could cause incorrect behaviour, a test failure, or a misleading result; minor = cleanup/style/nice-to-have. ` +
  `MINOR CAP: report AT MOST 3 minor findings — your highest-value three only; a long tail of minors is noise, not diligence.`

// v7: the anchor rule — reviewers downstream of other reviewers verify the chain instead of
// opening a fresh hunt. Without it each stage re-harvests a new batch of plausible-but-marginal
// findings and review never converges.
const ANCHOR_RULE =
  `ANCHOR RULE: the review ledger above is the chain of findings already raised this run; its statuses are AUTHORITATIVE. ` +
  `Do NOT re-raise, re-litigate, or restate ANY ledger item (whatever its status — "fixed" items were verified against the code, "refuted" items were disproven against the code). ` +
  `Earlier reviewers already harvested the high-value findings in their scope. Raise a NEW finding ONLY if it is blocking with concrete cited evidence AND clearly not a variant of a ledger item. When in doubt, don't.`

// The working-root block threaded through a task pipeline's every prompt when the task runs
// in its own worktree. Empty string when the task runs in the shared tree.
const rootNote = (wt) => wt
  ? `\nWORKING ROOT (task worktree): "${wt.worktreePath}" on branch "${wt.taskBranch}".\n` +
    `This task's WHOLE pipeline runs in its OWN git worktree — resolve EVERY repo-relative path in this prompt against that absolute root, run EVERY command (build/test/git) inside it (cd there, or use -C / --project flags), and NEVER read or write the main checkout. ` +
    `A cold first build there (fresh obj/bin/node_modules) is expected, not a defect.\n`
  : ''

// ===================== review ledger (plain script state — zero agent cost) =====================
// Every finding ever raised, with its lifecycle status. Threaded into downstream reviewers (with
// ANCHOR_RULE) so later stages verify the chain instead of hunting a fresh batch; returned with
// the run result so the human sees the full chain.
// statuses: open | fixed | refuted | routed-to-holistic | advisory | punted
const ledger = []
let _lid = 0
function ledgerAdd(origin, taskId, f, status) {
  const e = {
    id: 'L' + (++_lid), origin, taskId: taskId || '', status,
    title: f.title || (f.what || '').slice(0, 120), severity: f.severity || 'blocking',
    file: f.file || '', fixTarget: f.fixTarget || '',
    problem: (f.problem || f.why || '').slice(0, 240),
  }
  ledger.push(e)
  return e
}
function ledgerBlock(filter) {
  const rel = ledger.filter(filter || (() => true)).slice(0, 60)
  if (!rel.length) return ''
  return `\nREVIEW LEDGER (the findings chain so far; statuses authoritative):\n` +
    rel.map((e) => `- [${e.id}|${e.status}|${e.severity}] (${e.origin}${e.taskId ? ' ' + e.taskId : ''}) ${e.title}${e.fixTarget ? ` -> fix in ${e.fixTarget}` : ''}`).join('\n') + '\n'
}

// ===================== deterministic wave computation (validation/reporting + topo order) =====================
// Execution uses the DAG scheduler in Phase 4; this computes a topological order, surfaces
// ownership overlaps, and reports the dependency shape.
function computeWaves(tasks) {
  const assigned = {}, waves = [], overlaps = [], forcedChain = []
  let remaining = tasks.slice(), guard = 0
  while (remaining.length && guard++ < 200) {
    const ready = remaining.filter((t) => (t.deps || []).every((d) => assigned[d] !== undefined))
    if (!ready.length) {
      overlaps.push('Unresolvable deps among: ' + remaining.map((t) => t.id).join(', ') + ' — forced into serial single-task waves.')
      // One wave PER task — cyclic tasks must never run concurrently (they may share files/state).
      remaining.forEach((t) => { assigned[t.id] = waves.length; waves.push([t.id]); forcedChain.push(t.id) })
      remaining = []
      break
    }
    const wave = [], used = new Set()
    for (const t of ready) {
      const files = t.ownsFiles || []
      if (files.some((f) => used.has(f))) { overlaps.push(`Task "${t.id}" shares an owned file with a wave-sibling; serialized by the file lock.`); continue }
      files.forEach((f) => used.add(f)); wave.push(t.id)
    }
    wave.forEach((id) => { assigned[id] = waves.length }); waves.push(wave)
    remaining = remaining.filter((t) => assigned[t.id] === undefined)
  }
  return { waves, overlaps, forcedChain }
}

// Which tasks need worktree isolation? A task is POTENTIALLY CONCURRENT with another when neither
// is a (transitive) dependency ancestor of the other. Pure-chain segments get no worktree (zero
// overhead). forcedChain (cyclic) tasks are excluded: strictly serialized, may share files.
function computeIsolationSet(tasks, forcedChain) {
  const forced = new Set(forcedChain)
  const anc = {}
  tasks.forEach((t) => { anc[t.id] = new Set(t.deps || []) })
  let grew = true
  while (grew) {
    grew = false
    for (const t of tasks) {
      for (const d of [...anc[t.id]]) {
        for (const dd of (anc[d] || [])) {
          if (!anc[t.id].has(dd)) { anc[t.id].add(dd); grew = true }
        }
      }
    }
  }
  const iso = new Set()
  for (const a of tasks) {
    if (forced.has(a.id)) continue
    for (const b of tasks) {
      if (a.id === b.id || forced.has(b.id)) continue
      if (!(anc[a.id] && anc[a.id].has(b.id)) && !(anc[b.id] && anc[b.id].has(a.id))) { iso.add(a.id); break }
    }
  }
  return iso
}

// ===================== helpers =====================
function contractCtx(plan, taskId) {
  const rel = (plan.sharedContracts || []).filter((c) => c.owner === taskId || (c.consumers || []).includes(taskId))
  if (!rel.length) return ''
  return '\nSHARED CONTRACTS you must honour EXACTLY (do not invent your own values):\n' +
    rel.map((c) => `- ${c.id} = ${c.value} (owner: ${c.owner})`).join('\n') + '\n'
}

// v7: QA-phase ACs never reach task reviews, the gate, or demonstration — only prepare-qa can
// satisfy them (the v6 run failed its gate on a PR-body AC judged before the PR existed).
const taskPhaseCriteria = (plan) => (plan.acceptanceCriteria || []).filter((c) => c.phase !== 'qa')
const qaPhaseCriteria = (plan) => (plan.acceptanceCriteria || []).filter((c) => c.phase === 'qa')
const criteriaFor = (plan, taskId) => taskPhaseCriteria(plan).filter((c) => c.taskId === taskId)
const criteriaBlock = (cs, heading) => cs.length
  ? `\n${heading}\n${cs.map((c) => `- [${c.id}] ${c.text}`).join('\n')}\n`
  : ''

// Cross-cutting accumulators (plain script state — costs zero tokens to maintain).
const advisories = []      // non-blocking findings, surfaced to QA instead of discarded
const crossTaskHints = []  // blocking findings outside a task's ownership, fed to the Integrate phase

// v7: ONE batch verifier for a whole round of findings (was one agent per finding). Pairs carry
// {f: finding, e: ledger entry} so statuses update in place. A null/missing verdict keeps the
// finding (verifier error != refuted).
async function validateBatch(pairs, scope, phaseName, label, root) {
  if (!pairs.length) return pairs
  const verdicts = await ragent(
    `Skeptically verify this BATCH of review findings against the ACTUAL code. ${NOTE}\n${root || ''}` +
    `Read every cited file ONCE in the ${root ? 'task worktree above' : 'current working tree'}, then judge each finding. Scope: ${scope}.\n${VERDICT_LADDER}\n` +
    `Judge each finding INDEPENDENTLY — list order carries no information; do not let earlier verdicts anchor later ones.\n` +
    `Also: if a finding is real but its fixTarget names the wrong file (the fix must edit somewhere else), return the correct fixTarget.\n\n` +
    `FINDINGS:\n${JSON.stringify(pairs.map((p, i) => ({ index: i, title: p.f.title, file: p.f.file, fixTarget: p.f.fixTarget, location: p.f.location, problem: p.f.problem, evidence: p.f.evidence, fix: p.f.fix })))}`,
    { label, phase: phaseName, schema: BATCH_VERDICTS_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
  )
  const byIndex = new Map((((verdicts && verdicts.verdicts) || [])).map((v) => [v.index, v]))
  return pairs.filter((p, i) => {
    const v = byIndex.get(i)
    if (!v) return true // abstention keeps the finding live
    if (v.verdict === 'refuted') { p.e.status = 'refuted'; return false }
    if ((v.corrected || '').trim()) p.f.problem = v.corrected
    if ((v.fixTarget || '').trim()) { p.f.fixTarget = v.fixTarget; p.e.fixTarget = v.fixTarget }
    return true
  })
}

// v7: ONE batch recheck per fix round. Verifier abstention (null / missing index) keeps the
// finding OPEN — an unadjudicated defect must not silently die.
async function recheckBatch(pairs, phaseName, label, root) {
  if (!pairs.length) return pairs
  const res = await ragent(
    `Re-verify this BATCH of previously-confirmed findings after a fix attempt. ${NOTE}\n${root || ''}` +
    `Read the ${root ? 'task worktree' : 'current working-tree'} state of the cited files ONCE, then judge each finding. ` +
    `Return resolved=true ONLY if the defect is genuinely gone (quote the fixed line(s) as evidence). ` +
    `Judge each finding INDEPENDENTLY — list order carries no information; do not let earlier verdicts anchor later ones.\n` +
    `If a fix introduced an obvious new defect in the lines it touched, report it in "regression".\n\n` +
    `FINDINGS (as originally raised):\n${JSON.stringify(pairs.map((p, i) => ({ index: i, title: p.f.title, file: p.f.file, fixTarget: p.f.fixTarget, location: p.f.location, problem: p.f.problem, evidence: p.f.evidence })))}`,
    { label, phase: phaseName, schema: BATCH_RECHECK_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
  )
  const byIndex = new Map((((res && res.results) || [])).map((r) => [r.index, r]))
  return pairs.filter((p, i) => {
    const r = byIndex.get(i)
    if (!r) return true // abstain = still open
    if (r.resolved && !(r.regression || '').trim()) { p.e.status = 'fixed'; return false }
    if (r.resolved && (r.regression || '').trim()) {
      p.f = { ...p.f, title: `${p.f.title} (regression after fix)`, problem: r.regression, evidence: r.evidence }
      p.e.title = p.f.title
    }
    return true
  })
}

// Adversarial refute gate for PLAN-review findings (deliberately precision-biased: plan
// false-positives drive churn). One BATCH agent: one plan read, all verdicts.
async function adjudicatePlanFindings(findings, plan) {
  return ragent(
    `You are a skeptical adjudicator for a PLAN. READ the plan DOCUMENT at "${plan.planDocPath}" ONCE (the full detail) and use this orchestration skeleton for ownership/deps: ${JSON.stringify({ tasks: plan.tasks, sharedContracts: plan.sharedContracts })}. ${NOTE}\n` +
    `For EACH finding below decide whether it is a GENUINELY BLOCKING defect in the plan, or a non-issue / nitpick / style preference. BINARY per finding — "confirmed" or "refuted", indexed to the input order. Judge each finding INDEPENDENTLY — list order carries no information; do not let earlier verdicts anchor later ones.\n` +
    `Default to "refuted" unless it identifies a concrete defect that would cause a real bug, a missed spec acceptance-criterion, a mis-tagged acceptance-criterion phase (a task-phase AC that only the QA step could satisfy, or vice versa), or a broken parallel decomposition (e.g. a shared value owned-by/duplicated-across parallel siblings instead of hoisted to one foundational owner, an inverted TDD/dep order, or an undeclared API a sibling task needs).\n` +
    `THE DOCUMENT IS AUTHORITATIVE: the skeleton is a lossy scheduling projection — a finding that something is "missing from the skeleton" is REFUTED when the document covers it (skeleton findings are only valid for deps/ownsFiles mechanics). Judge findings against the plan document + skeleton — NOT against whether a "plan file" with those task IDs exists elsewhere.\n\n` +
    `FINDINGS:\n${JSON.stringify(findings.map((f, i) => ({ index: i, ...f })))}`,
    { label: 'plan-adjudicate-batch', phase: 'Plan review', schema: PLAN_VERDICTS_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
  )
}

// Per-task review: ONE round of lens reviews -> ONE batch verify (3-state) -> ONE fix ->
// ONE batch re-verify. Returns open findings (empty if clean).
// v7 changes vs v6: lenses collapsed by the caller (spec; merged code+test quality), validators
// and rechecks batched, MAX_TASK_FIX=1, routing by fixTarget (not symptom file), ledger threaded.
async function reviewFixLoop(task, kind, lenses, phaseName, extraCtx, root) {
  const lctx = ledgerBlock((e) => e.taskId === task.id)
  const reviews = await parallel(lenses.map((l) => () =>
    ragent(
      `Independent ${kind} review of task "${task.id}". ${NOTE}\n${root || ''}` +
      `Inspect the ${root ? 'task-worktree' : 'working-tree'} changes to these files ONLY: ${JSON.stringify(task.ownsFiles)} (you may READ siblings for context). ` +
      `Cross-task/cross-file concerns are handled by a later integration phase — still REPORT them (they will be routed there), but set fixTarget to the file the fix must actually edit.\n` +
      `${RECALL_RULE}\n` +
      (lctx ? `${lctx}${ANCHOR_RULE}\n` : '') +
      `Blocking findings MUST cite exact evidence (<=2 lines). Be terse.\n` +
      `FOCUS (${l.key}): ${l.focus}${extraCtx || ''}`,
      { label: `review:${task.id}:${l.key}`, phase: phaseName, schema: REVIEW_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
    )
  ))
  const all = reviews.filter(Boolean).flatMap((r) => r.findings || [])
  // Minor findings: keep for the QA report (never burn fix-cycle tokens on them).
  all.filter((f) => f.severity === 'minor').forEach((f) => {
    ledgerAdd(`${kind}-review`, task.id, f, 'advisory')
    advisories.push({ where: task.id, title: f.title, file: f.file, fix: f.fix })
  })
  let pairs = all.filter((f) => f.severity === 'blocking').map((f) => ({ f, e: ledgerAdd(`${kind}-review`, task.id, f, 'open') }))
  // Route findings whose FIX lies outside this task's ownership to the Integrate phase — the v6
  // run burned 3 doomed fix cycles on a finding its fixer was forbidden to fix.
  const inOwn = (ft) => (task.ownsFiles || []).some((own) => (ft || '').includes(own.split('/').pop()))
  const route = (p) => {
    p.e.status = 'routed-to-holistic'
    crossTaskHints.push({ fromTask: task.id, title: p.f.title, file: p.f.fixTarget || p.f.file, problem: p.f.problem })
  }
  const outOfScope = pairs.filter((p) => !inOwn(p.f.fixTarget))
  if (outOfScope.length) {
    log(`review:${task.id}: ${outOfScope.length} blocking finding(s) whose fix lies outside owned files -> routed to integrate`)
    outOfScope.forEach(route)
  }
  pairs = pairs.filter((p) => inOwn(p.f.fixTarget))
  if (!pairs.length) return []
  pairs = await validateBatch(pairs, `task ${task.id}`, phaseName, `validate:${task.id}:${kind}`, root)
  // A validator-corrected fixTarget may move a finding out of ownership — re-route, don't doom-loop.
  const movedOut = pairs.filter((p) => !inOwn(p.f.fixTarget))
  if (movedOut.length) { movedOut.forEach(route); pairs = pairs.filter((p) => inOwn(p.f.fixTarget)) }
  for (let cycle = 0; pairs.length && cycle < MAX_TASK_FIX; cycle++) {
    if (lowBudget()) { log(`review:${task.id}: token budget low — ${pairs.length} finding(s) left to the punch list`); break }
    await ragent(
      `Fix these validated ${kind} findings for task "${task.id}". ${NOTE}\n${root || ''}` +
      `Edit ONLY these files: ${JSON.stringify(task.ownsFiles)}. Keep tests green. Leave every change uncommitted — the land/commit step owns committing.\n\n` +
      `FINDINGS:\n${JSON.stringify(pairs.map((p) => p.f))}`,
      { label: `fix:${task.id}:${kind}:c${cycle}`, phase: phaseName, model: HEAVY_MODEL, agentType: 'general-purpose' }
    )
    pairs = await recheckBatch(pairs, phaseName, `recheck:${task.id}:${kind}:c${cycle}`, root)
  }
  return pairs.map((p) => p.f) // still-open findings -> surfaced on the punch list
}

// ===================== worktree lifecycle =====================
// Why isolation: parallel tasks owning different files in the SAME compilation unit cannot
// validate concurrently in one tree. Isolation is at the TASK-PIPELINE level (NOT per-agent — a
// per-agent worktree would hide the implementer's edits from its own reviewers/fixers). The
// worktree branches from the feature branch AFTER the task's deps landed (the DAG scheduler
// guarantees ordering). Landing is a serialized merge; disjoint ownsFiles make it conflict-free
// BY CONSTRUCTION, so a conflict is a loud ownership-violation alarm — never resolve it.
// v7: worktree CREATION is folded into the implementer (step 0) — a dedicated ~22K setup agent
// per task was pure spawn-floor overhead. `git worktree add` takes only brief locks; the
// implementer retries once on a transient lock error and falls back to the shared tree on failure.

const wtCreateBlock = (task, scout) =>
  `STEP 0 — create your isolated git worktree BEFORE any other work:\n` +
  `- MAIN_ROOT = output of \`git rev-parse --show-toplevel\`. WT_PATH = "<parent directory of MAIN_ROOT>/devcycle-wt/${WT_SLUG}/${task.id}" as an ABSOLUTE path (worktrees live OUTSIDE the main checkout so builds/scans never see them).\n` +
  `- If WT_PATH already exists from a prior attempt of THIS task on branch "task/${task.id}", reuse it. Otherwise: clean any remains of a dead prior run, ignoring errors (\`git worktree remove --force "<WT_PATH>"\`; \`git worktree prune\`; \`git branch -D "task/${task.id}"\`), then \`git worktree add "<WT_PATH>" -b "task/${task.id}" "${scout.branch}"\`. On a transient lock/ref error, retry ONCE after a few seconds.\n` +
  `- Verify: \`git -C "<WT_PATH>" rev-parse --abbrev-ref HEAD\` prints "task/${task.id}". Then do ALL your work inside WT_PATH and report worktreePath=WT_PATH, taskBranch="task/${task.id}".\n` +
  `- If creation fails even after the retry, fall back to working in the MAIN checkout (report worktreePath="" and taskBranch="") — do NOT improvise an alternative location or branch name.\n`

async function landTask(task, wt, scout) {
  return ragent(
    `Land one task's isolated worktree onto the feature branch. ${NOTE}\n` +
    `Task "${task.id}". Worktree: "${wt.worktreePath}" on branch "${wt.taskBranch}". Feature branch: "${scout.branch}".\n` +
    `1. COMMIT in the worktree (use \`git -C "${wt.worktreePath}" ...\` for every worktree command): verify HEAD is "${wt.taskBranch}" (NEVER main/master — if it is, stop and report); stage ONLY these files by explicit path: ${JSON.stringify(task.ownsFiles)}; commit. COMMIT MESSAGE RULE (overrides defaults): NO reference to Claude/AI/co-authorship — no "Co-Authored-By", no "made with". Normal conventional-commit message. If nothing to commit, set committed=false and continue.\n` +
    `2. MERGE from the MAIN checkout (the current directory): verify the current branch is "${scout.branch}"; run \`git merge --no-ff "${wt.taskBranch}" -m "<conventional message for task ${task.id}>"\` (same no-AI message rule).\n` +
    `3. IF THE MERGE CONFLICTS: run \`git merge --abort\`, set conflict=true, list the conflicting files, and STOP. Do NOT resolve conflicts — under disjoint task ownership a conflict means some task edited files it does not own; that must surface loudly, not be papered over. Leave the worktree and branch in place for forensics.\n` +
    `4. On clean merge: \`git worktree remove --force "${wt.worktreePath}"\`; \`git branch -d "${wt.taskBranch}"\`. Report the merged commit hash.\n` +
    `Do NOT push, merge to main, or open a PR.`,
    { label: `land:${task.id}`, phase: 'Implement', schema: LAND_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
  )
}

async function implementTask(plan, task, vplan, useIso) {
  const testCmdNote = vplan && vplan.unitTest
    ? `\nProject test command (from discovery): ${vplan.unitTest}${vplan.envSetup ? ` (env setup first: ${vplan.envSetup})` : ''}`
    : ''
  const implPrompt = (retryNote) =>
    `Implement ONE task. ${NOTE}\n` +
    (retryNote || '') +
    (useIso ? wtCreateBlock(task, scout) : '') +
    (useIso
      ? `You have the worktree to YOURSELF, but edit ONLY these files (other tasks own the rest and your branch merges back): ${JSON.stringify(task.ownsFiles)}.${contractCtx(plan, task.id)}\n`
      : `You are in a SHARED working tree. Edit ONLY these files: ${JSON.stringify(task.ownsFiles)}; other tasks own other files concurrently.${contractCtx(plan, task.id)}\n`) +
    `TASK ${task.id}: ${task.description}\n` +
    `Read THIS task's section in the plan DOCUMENT at "${plan.planDocPath}" for its full acceptance criteria, red-test-first TDD steps, test design, and gotchas (and the spec for broader context).${testCmdNote}\n` +
    `Protocol: write the failing test first; implement until green; self-review (does it assert the RIGHT invariant? would a plausible mutation be caught?); fix; run the task's tests if runnable here and capture the outcome. Leave all changes uncommitted (a dedicated later step owns committing). Report status honestly.`
  let impl = await ragent(implPrompt(''), { label: `impl:${task.id}`, phase: 'Implement', schema: IMPL_RESULT_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' })
  if (!impl || impl.status === 'blocked' || impl.status === 'needs_context') {
    impl = await ragent(
      implPrompt(`RETRY: the prior attempt ${impl ? `reported ${impl.status.toUpperCase()}: ${impl.notes || ''}` : 'returned no result (skipped or errored)'} — reuse its worktree if it exists (\`git worktree list\`). Make concrete progress or report what is genuinely impossible here.\n`),
      { label: `impl-retry:${task.id}`, phase: 'Implement', schema: IMPL_RESULT_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' }
    )
  }
  // A null implementer is a FAILED task, never 'done'.
  if (!impl) return { id: task.id, status: 'blocked', open: [], note: `implementer returned no result (skipped or errored) after retry${useIso ? ` — a worktree may be stranded under devcycle-wt/${WT_SLUG}/${task.id}` : ''}`, filesChanged: [] }
  if (impl.status === 'blocked') return { id: task.id, status: 'blocked', open: [], note: impl.notes || 'blocked', filesChanged: impl.filesChanged || [] }
  const wt = (useIso && (impl.worktreePath || '').trim()) ? { worktreePath: impl.worktreePath, taskBranch: impl.taskBranch || `task/${task.id}` } : null
  if (useIso && !wt) log(`task ${task.id}: implementer fell back to the SHARED tree (worktree creation failed)`)
  const root = rootNote(wt)
  // Spec-compliance GATE first, then quality (per the subagent-driven-development pattern).
  // `open` accumulates OUTSIDE the try so a late throw can never erase confirmed findings.
  const open = []
  let commit = ''
  try {
    // v8: effort tiers. A small task gets ONE combined review pass (spec+code+tests in one context
    // load); standard tasks keep the two-stage gate (spec first, then quality on the post-fix state).
    // The size claim is re-checked deterministically — a mis-tagged big task falls back to standard.
    const small = task.size === 'small'
      && (task.ownsFiles || []).length <= 2
      && criteriaFor(plan, task.id).length <= 3
      && !(plan.sharedContracts || []).some((c) => c.owner === task.id)
    if (small) {
      open.push(...await reviewFixLoop(task, 'combined', [
        { key: 'combined', focus: 'THREE angles, ALL mandatory: (a) SPEC — does the change satisfy every acceptance criterion below EXACTLY, nothing extra, nothing missed? NEGATIVE CONSTRAINTS: separately enumerate every "must not / never / only / exactly" constraint in this task\'s criteria and verify EACH one explicitly — negated constraints are the statistically most-missed class in review. (b) CODE — correctness bugs, edge cases, error handling, reuse, matching surrounding conventions; (c) TESTS — do tests assert the RIGHT thing (the invariant, not a stub)? mutation-resilient and specific? any tautology/over-mock/flaky construct/missing equivalence class?' },
      ], 'Implement', criteriaBlock(criteriaFor(plan, task.id), 'THIS TASK\'S ACCEPTANCE CRITERIA (the closed checklist):'), root))
    } else {
      open.push(...await reviewFixLoop(task, 'spec', [
        { key: 'spec', focus: 'Does the change satisfy the spec for this task EXACTLY — every acceptance criterion below, nothing extra, nothing missed? NEGATIVE CONSTRAINTS: separately enumerate every "must not / never / only / exactly" constraint in this task\'s criteria and verify EACH one explicitly — negated constraints are the statistically most-missed class in review.' },
      ], 'Implement', criteriaBlock(criteriaFor(plan, task.id), 'THIS TASK\'S ACCEPTANCE CRITERIA (the closed checklist):'), root))
      open.push(...await reviewFixLoop(task, 'quality', [
        { key: 'quality', focus: 'TWO angles, both mandatory: (a) CODE — correctness bugs, edge cases, error handling, reuse, matching surrounding conventions; (b) TESTS — do tests assert the RIGHT thing (the invariant, not a stub)? mutation-resilient and specific? any tautology/over-mock/flaky construct/missing equivalence class?' },
      ], 'Implement', '', root))
    }
    if (wt) {
      // Commit-in-worktree + serialized merge-back. Conflict = ownership violation (LOUD).
      const land = await serialize(() => landTask(task, wt, scout))
      if (!land) {
        return {
          id: task.id, status: 'partial', open,
          note: `land agent returned no result — task work stranded in worktree "${wt.worktreePath}" on ${wt.taskBranch}`,
          testOutcome: impl.testOutcome, filesChanged: impl.filesChanged || [], commit: '',
        }
      }
      if (land.conflict) {
        return {
          id: task.id, status: 'partial', open,
          note: `OWNERSHIP VIOLATION at land: merge of ${wt.taskBranch} conflicted on ${JSON.stringify(land.conflictFiles || [])} — aborted; work left on ${wt.taskBranch} in "${wt.worktreePath}" for forensics. ${land.notes || ''}`,
          testOutcome: impl.testOutcome, filesChanged: impl.filesChanged || [], commit: '',
        }
      }
      if (!land.merged) {
        return {
          id: task.id, status: 'partial', open,
          note: `land did not merge: ${land.notes || 'no reason given'} — work on ${wt.taskBranch}`,
          testOutcome: impl.testOutcome, filesChanged: impl.filesChanged || [], commit: '',
        }
      }
      commit = (land.commitHash || '').slice(0, 200)
    } else {
      // Shared-tree task: atomic commit (serialized), this task's files only. Mechanical -> light model.
      const c = await serialize(() => ragent(
        `Commit task "${task.id}" for human QA. ${NOTE}\n` +
        `1. You should be on feature branch "${scout.branch}" (verified at scout). Sanity-check you are NOT on main/master; if you are, do NOT commit — report that.\n` +
        `2. Stage and commit ONLY these files: ${JSON.stringify(task.ownsFiles)} (use explicit paths; other tasks' edits stay unstaged).\n` +
        `3. COMMIT MESSAGE RULE (overrides defaults): NO reference to Claude/AI/co-authorship — no "Co-Authored-By", no "made with". Normal conventional-commit message.\n` +
        `4. Do NOT push, merge, or open a PR. Report the commit hash and files committed.`,
        { label: `commit:${task.id}`, phase: 'Implement', model: REVIEW_MODEL, agentType: 'general-purpose' }
      ))
      commit = typeof c === 'string' ? c.slice(0, 200) : ''
    }
  } catch (e) {
    if (e instanceof PauseError) throw e
    log(`task ${task.id}: review/commit step threw — ${(e && e.message) || e}`)
    return {
      id: task.id, status: 'partial', open,
      note: 'aborted mid-review/commit: ' + ((e && e.message) || e) + (wt ? ` (worktree "${wt.worktreePath}" may need manual cleanup)` : ''),
      testOutcome: impl.testOutcome, filesChanged: impl.filesChanged || [], commit: '',
    }
  }
  return {
    id: task.id,
    status: open.length ? 'partial' : impl.status,
    open,
    testOutcome: impl.testOutcome,
    filesChanged: impl.filesChanged || [],
    commit,
  }
}

// ===================== Phase 0: Scout (branch guard + conventions; validation discovery in parallel) =====================
phase('Scout')
const vplanPromise = ragent(
  `Discover this project's REAL validation entrypoints, maintaining the project's devcycle RUNBOOK. ${NOTE}\n` +
  `THE RUNBOOK: read ".devcycle/runbook.json" at the repo root if it exists — it persists prior runs' discovery: {commands: {...the fields you return...}, knownGaps: [...], notes}. It is a CLAIM, not a fact: SPOT-VERIFY it (each command's tool exists and responds to --version/--help or an equivalent cheap probe; paths exist). Reuse verified entries instead of re-discovering; re-discover anything stale or missing.\n` +
  `If the runbook does NOT exist, discover from scratch: inspect package.json scripts, Makefile, CLAUDE.md, README, docker-compose, and any run/verify scripts (e.g. e2e runners, scene-runner/UI-driver test harnesses, screenshot helpers). Return the actual commands a person uses to build, typecheck, lint, run the unit/integration tests, start the app, seed test data, run the e2e/UI suite that produces artifacts, run a bounded SOAK that observes runtime invariants over time, and capture VISUAL/tooling artifacts — plus where artifacts land. CRITICAL: capture envSetup — any environment variables the docs say must be set, with their EXACT documented values — runners execute these lines verbatim before each command. Use "" for anything that genuinely doesn't exist.\n` +
  `KNOWN GAPS DISCIPLINE: knownGaps lists what this environment/project permanently cannot prove (no linter configured, needs a human feel-judgement, headless runtime cannot render). For each EXISTING gap: re-verify it is still true — if you can now disprove it (a ~10-minute experiment beats an assumption), REMOVE it and record that in runbookChanges. Only add a gap you have actually attempted and failed. NEW gaps get status "needs-fix" (the human must rule); never invent status "accepted" yourself — only keep "accepted" if the file already says so.\n` +
  `WRITE the updated runbook back to ".devcycle/runbook.json" (create the .devcycle directory if needed), and return the same data in your structured output, with runbookChanges listing every add/update/removal/challenge you made ([] if nothing changed).\n` +
  `Be concrete and correct; these commands will be executed.`,
  { label: 'discover-validation', phase: 'Scout', schema: VPLAN_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
).then((r) => r, () => null) // swallow early rejection — this promise floats unawaited until Phase 4
const scout = await ragent(
  `You are the scout for an autonomous implementation run. ${NOTE}\n` +
  `1. BRANCH GUARD (hard rule: never implement on main/master): report the current branch. If it is main/master, create and switch to a feature branch named from the spec file (e.g. feat/<spec-slug>). If already on a feature branch, keep it.\n` +
  `2. Run \`git status\`: list any pre-existing uncommitted files (they will NOT be committed by this run, but reviewers must not mistake them for new work).\n` +
  `3. Read the repo's CLAUDE.md (and any nested ones) and summarise — tersely — the conventions an implementer/reviewer MUST know (naming, layering rules, footguns, test discipline).\n` +
  `Set onProtectedBranch=true ONLY if you end up still on main/master.`,
  { label: 'scout', phase: 'Scout', schema: SCOUT_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
)
if (!scout) {
  return { specPath: SPEC_PATH, error: 'Scout returned no result (skipped or errored) — refusing to implement without the branch guard. Relaunch.' }
}
if (scout.onProtectedBranch) {
  return { specPath: SPEC_PATH, error: `Refusing to run: still on a protected branch ("${scout.branch}") after scout. Create a feature branch and relaunch.` }
}
if ((scout.dirtyFiles || []).length) log(`Scout: ${scout.dirtyFiles.length} pre-existing dirty file(s) — excluded from commits`)
log(`Scout: branch "${scout.branch}"${scout.branchCreated ? ' (created)' : ''}`)

// ===================== Phase 1: Plan (writing-plans quality, AS A DOCUMENT + thin orchestration skeleton) =====================
// The full plan is a markdown DOCUMENT on disk (writing-plans quality, no size ceiling). The structured
// output is ONLY the orchestration skeleton the scheduler needs (ids/deps/ownsFiles/contracts) + a pointer
// to the document. This keeps plan QUALITY unbounded while keeping the scheduler's payload small.
const PLAN_DOC = SPEC_PATH.replace(/[\\/]specs[\\/]/, '/plans/').replace(/(-design)?\.md$/i, '') + '-plan.md'
phase('Plan')
let plan = await ragent(
  `You are the planning agent. ${NOTE}\n` +
  `Read the spec and explore the repo to ground paths in reality. Use the superpowers:writing-plans skill to produce a HIGH-QUALITY plan (red/green TDD, YAGNI).\n` +
  (scout.conventions ? `Repo conventions (from scout — honour them):\n${scout.conventions}\n` : '') +
  `OUTPUT HAS TWO PARTS:\n` +
  `1. WRITE A FULL PLAN DOCUMENT (markdown) to "${PLAN_DOC}" (create the directory if needed). This is writing-plans quality with NO size limit: an overview, then a section PER TASK containing — that task's acceptance criteria, the red-test-first TDD steps and exact test design, implementation notes, and edge cases/gotchas — plus a shared-contracts section (each: canonical value, the ONE owning task, consumers, rationale). This DOCUMENT is the source of truth the implementers and reviewers read.\n` +
  `2. RETURN the orchestration skeleton (structured, terse — this is for SCHEDULING, depth lives in the document): planDocPath="${PLAN_DOC}"; acceptanceCriteria (every testable spec requirement, ONE line each, mapped to a taskId, each tagged with its phase — see below); tasks (id, ONE-LINE description, deps, ownsFiles); sharedContracts (id, value, owner, consumers).\n` +
  `RULES:\n` +
  `- ownsFiles lists EVERY file a task creates/edits, repo-relative, DISJOINT across parallel tasks.\n` +
  `- SIZE TAGS: tag each task size:"small" ONLY when it owns <=2 files AND has <=3 task-phase acceptance criteria AND owns no shared contract; otherwise size:"standard". When in doubt, "standard".\n` +
  `- deps capture true CODE ordering only — including compile-time deps (if task B's files reference task A's types/symbols, B deps on A even if the spec doesn't say so). Do NOT encode runtime/verification ordering in prose — model it as a sharedContract or a real dep.\n` +
  `- SHARED-STATE HOIST RULE (hard): every value/symbol/type/constant/file shared by 2+ tasks MUST be owned by ONE foundational task that runs FIRST (no deps); all other tasks DEPEND ON it and CONSUME it — never re-own, re-define, or re-literal a shared value across parallel siblings. Unowned/split shared values are the #1 source of silent cross-task bugs.\n` +
  `- PARALLELISM NOTE: potentially-concurrent tasks each get their OWN git worktree and validate independently, merging back on completion — so disjoint ownership is mechanically enforced at merge time. Prefer real parallelism where the dependency structure allows it; do NOT serialize tasks just to avoid build contention.\n` +
  `- AC PHASE TAGS (hard): tag each acceptance criterion phase:"task" (satisfiable by implementation code/tests, provable BEFORE any PR exists) or phase:"qa" (only satisfiable by the run's final QA step — PR body content, pushed-branch state, checklists). QA-phase ACs use taskId:"QA". NEVER tag as "task" anything that requires a PR, a push, a merge, post-merge effects, or a human at a keyboard — the prior run failed its validation gate on a PR-body AC judged before the PR existed.\n` +
  `- RUN POWERS (write ACs THIS RUN can complete): the run implements, commits per task, PUSHES the feature branch, and OPENS A PR — the QA report (including any spec-mandated checklist) becomes the PR body, written by the run's final phase, NOT by a task. It NEVER merges and cannot act on post-merge state. Do NOT assign push/PR steps to an implementation task (task agents are forbidden to push; the run's QA phase owns it).\n` +
  `- Cover the spec; invent nothing. The skeleton text stays terse; the DEPTH goes in the document.`,
  { label: 'author-plan', phase: 'Plan', schema: PLAN_SCHEMA, agentType: 'general-purpose' }
)
if (!plan) {
  return { specPath: SPEC_PATH, error: 'Planning agent returned no result — cannot proceed without a plan.' }
}

// ===================== Phase 2: Plan review (FRESH EYES: critique -> refute -> ONE revise) =====================
// v7: 2 critics, down from 4 — in the v6 run the testability lens went 0-for-5 confirmed (pure
// adjudication load) and spec-fidelity/decomposition/contracts produced all 4 confirmed findings.
// Per-task test review covers testability later, against real code instead of a plan.
phase('Plan review')
const PLAN_LENSES = [
  { key: 'spec-coverage', focus: 'Every acceptanceCriteria entry maps to a real task and the tasks cover the closed checklist; nothing invented beyond the spec. PHASE TAGS: is every AC that needs a PR/push/post-merge state tagged phase:"qa" (and nothing else)? A task-phase AC no implementation task could ever prove is a blocking defect.' },
  { key: 'decomposition-contracts', focus: 'File ownership disjoint across parallel tasks? deps acyclic AND complete (including compile-time deps — sibling files referencing another task\'s types)? each task independently implementable+testable? HOIST RULE: is every value/symbol/artifact shared by 2+ tasks owned by ONE foundational task (runs first) that all consumers dep on — NOT co-owned, re-literaled, or contradicted across siblings (e.g. two tasks given different implementations of the same method)?' },
]
// SINGLE-PASS plan review (lens critics -> adversarial refute -> ONE revise -> move on). No convergence
// loop: LLM review is sampling, so looping to zero mostly burns rounds refuting nitpicks. The
// integrate pass + live validation are the real backstops.
let planFindingsUnresolved = []
const critiques = await parallel(PLAN_LENSES.map((l) => () =>
  ragent(`Fresh-eyes review of this PLAN along the "${l.key}" lens. ${NOTE}\nREAD the plan DOCUMENT at "${plan.planDocPath}" (full detail) and use this orchestration skeleton for ownership/deps:\n${JSON.stringify({ acceptanceCriteria: plan.acceptanceCriteria, tasks: plan.tasks, sharedContracts: plan.sharedContracts })}\nTHE DOCUMENT IS AUTHORITATIVE; the skeleton is a lossy scheduling projection — do NOT raise "missing from the skeleton" findings when the document covers it (skeleton concerns are only valid for deps/ownsFiles mechanics; this was the #1 false-positive source in prior runs).\nReport only BLOCKING findings with a concrete fix to the plan. Terse.\nFOCUS: ${l.focus}`,
    { label: `plan-critic:${l.key}`, phase: 'Plan review', schema: CRITIQUE_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' })
))
const raised = critiques.filter(Boolean).flatMap((c) => c.blockingFindings || [])
// Adversarial refute gate: each finding is confirmed or refuted (keeps nitpicks out of the revise).
// A null adjudication keeps the finding (adjudicator error != refuted).
let confirmed = raised
if (raised.length) {
  const batch = await adjudicatePlanFindings(raised, plan)
  const byIndex = new Map(((batch && batch.verdicts) || []).map((v) => [v.index, v.verdict]))
  confirmed = raised.filter((f, i) => byIndex.get(i) !== 'refuted')
}
log(`Plan review (single pass): ${raised.length} raised -> ${confirmed.length} confirmed (${raised.length - confirmed.length} refuted)`)
if (confirmed.length) {
  // ONE revise pass on the confirmed findings, then move on (no re-review; integrate + live validation catch residue).
  const revised = await ragent(
    `Revise the plan to resolve these CONFIRMED blocking findings. EDIT the plan DOCUMENT at "${plan.planDocPath}" in place (keep writing-plans quality and per-task detail), THEN return the updated orchestration skeleton (planDocPath unchanged; acceptanceCriteria with phase tags, tasks, sharedContracts reflecting the edits). Keep disjoint ownership and the hoist rule; do NOT introduce new contract mismatches. ${NOTE}\n\nCURRENT SKELETON:\n${JSON.stringify(plan)}\n\nFINDINGS:\n${JSON.stringify(confirmed)}`,
    { label: 'revise-plan', phase: 'Plan review', model: HEAVY_MODEL, agentType: 'general-purpose', schema: PLAN_SCHEMA }
  )
  if (revised) {
    plan = revised
  } else {
    // Never let a failed revise nuke a good plan — keep the prior plan, surface the findings.
    log('revise-plan returned no result — keeping the prior plan; confirmed findings carried to the punch list')
    planFindingsUnresolved = confirmed
  }
}

// ===================== Phase 3: Schedule + contract assertions =====================
const { waves, overlaps, forcedChain } = computeWaves(plan.tasks || [])
overlaps.forEach((o) => log('SCHEDULE: ' + o))
const taskIds = new Set((plan.tasks || []).map((t) => t.id))
;(plan.sharedContracts || []).forEach((c) => {
  if (!taskIds.has(c.owner)) log(`CONTRACT WARNING: "${c.id}" owner "${c.owner}" is not a task.`)
})
;(plan.tasks || []).forEach((t) => (t.deps || []).forEach((d) => {
  if (!taskIds.has(d)) log(`DEP WARNING: task "${t.id}" depends on unknown task "${d}" — that dep cannot be honoured.`)
}))
// QA-phase ACs must not be mapped to implementation tasks (and task-phase ACs must map to real tasks).
;(plan.acceptanceCriteria || []).forEach((c) => {
  if (c.phase === 'qa' && taskIds.has(c.taskId)) log(`AC WARNING: qa-phase criterion "${c.id}" is mapped to task "${c.taskId}" — it will NOT gate that task; prepare-qa owns it.`)
  if (c.phase !== 'qa' && !taskIds.has(c.taskId)) log(`AC WARNING: task-phase criterion "${c.id}" maps to unknown task "${c.taskId}" — no task review will check it.`)
})
const isoSet = computeIsolationSet(plan.tasks || [], forcedChain)
const QA_ACS = qaPhaseCriteria(plan)
log(`Scheduled ${(plan.tasks || []).length} task(s) (${waves.length} topological wave(s), DAG-executed); ${(plan.sharedContracts || []).length} shared contract(s); ${(plan.acceptanceCriteria || []).length} acceptance criteria (${QA_ACS.length} qa-phase).`)
log(isoSet.size
  ? `Isolation: ${isoSet.size} potentially-concurrent task(s) get their own worktree (created by their implementer): ${[...isoSet].join(', ')}; the rest run in the shared tree.`
  : 'Isolation: pure dependency chain — no worktrees needed, all tasks run in the shared tree.')
const taskById = {}; (plan.tasks || []).forEach((t) => { taskById[t.id] = t })

// ===================== Phase 4: Implement (DAG scheduler: a task starts the moment its deps + file locks clear) =====================
// No wave barriers: each task awaits exactly (a) its declared deps and (b) a per-file lock chain
// that preserves the disjoint-ownership invariant even when the plan violates it. The runtime's
// concurrency cap does the rest. Isolated tasks create their worktree inside the implementer
// (AFTER deps land, so it contains every dependency commit) and merge back via the serialized
// land step. File locks settle only after the task LANDS, so a downstream task's worktree always
// branches from a feature branch that includes its deps.
phase('Implement')
const vplan = (await vplanPromise) || {}
// v8: the runbook is SURFACED every run — silent baked-in assumptions are how false facts
// (e.g. "this project cannot capture screenshots") become permanent.
const RUNBOOK_GAPS = vplan.knownGaps || []
const RUNBOOK_CHANGES = vplan.runbookChanges || []
if (RUNBOOK_CHANGES.length) log(`Runbook: ${RUNBOOK_CHANGES.length} change(s) this run — ${RUNBOOK_CHANGES.join(' | ').slice(0, 400)}`)
if (RUNBOOK_GAPS.length) log(`Runbook: ${RUNBOOK_GAPS.length} known gap(s) (${RUNBOOK_GAPS.filter((g) => g.status === 'needs-fix').length} need a human ruling)`)
const fileLocks = new Map() // file -> settled-promise of the last task that owns it
const taskDone = {}         // taskId -> promise of its result record
// Cyclic tasks have unsatisfiable declared deps — chain each forced task on its predecessor so
// they run strictly serially.
const forcedPrev = new Map()
forcedChain.forEach((id, i) => { if (i > 0) forcedPrev.set(id, forcedChain[i - 1]) })
for (const id of waves.flat()) { // topological order, so deps are scheduled before dependents
  const t = taskById[id]
  const depPs = (t.deps || []).map((d) => taskDone[d]).filter(Boolean)
  if (forcedPrev.has(id) && taskDone[forcedPrev.get(id)]) depPs.push(taskDone[forcedPrev.get(id)])
  const lockPs = (t.ownsFiles || []).map((f) => fileLocks.get(f)).filter(Boolean)
  const p = Promise.all([...depPs, ...lockPs])
    .then(() => implementTask(plan, t, vplan, isoSet.has(id)))
    .then((r) => { log(`task ${r.id}: ${r.status}`); return r })
    .catch((e) => {
      if (e instanceof PauseError) throw e
      return { id: t.id, status: 'blocked', open: [], note: 'scheduler/agent error: ' + ((e && e.message) || e), filesChanged: [] }
    })
  const settled = p.then(() => { }, () => { })
  ;(t.ownsFiles || []).forEach((f) => fileLocks.set(f, settled))
  taskDone[id] = p
}
const taskResults = await Promise.all(Object.values(taskDone))

// ===================== Scope block (authoritative change context, built in plain code — zero agent cost) =====================
const SCOPE_BLOCK =
  `## Change scope (authoritative — do not re-derive)\n` +
  `Branch: ${scout.branch}\nSpec: ${SPEC_PATH}\nPlan doc: ${plan.planDocPath}\n` +
  `Tasks and files changed:\n` +
  taskResults.map((r) => `- ${r.id} [${r.status}]: ${(r.filesChanged || []).join(', ') || '(none reported)'}`).join('\n') + '\n' +
  ((scout.dirtyFiles || []).length ? `Pre-existing dirty files (NOT part of this change — ignore): ${scout.dirtyFiles.join(', ')}\n` : '') +
  (scout.conventions ? `Conventions: ${scout.conventions}\n` : '')

// ===================== Phase 5: Integrate (gate FIRST -> one holistic review -> coordinated fix -> re-gate) =====================
// v7 restructure, from the v6 run's hardest lesson: the only true integration bug sailed past
// 2.3M tokens of review reading and was caught by the 96K mechanical gate — but the gate ran in
// the Validate phase, where nobody had fix authority, so a trivially-fixable stale test went to
// the punch list. Now: every isolated task has LANDED, so (1) run the gate immediately — the
// compiler/test-suite is the cheapest cross-file-contract checker; (2) ONE holistic reviewer
// (v6 ran three lenses; two produced zero blockers) anchored to the ledger; (3) the coordinated
// fixer gets review findings AND gate failures; (4) re-gate if anything was fixed.
phase('Integrate')
const TASK_CRITERIA = criteriaBlock(taskPhaseCriteria(plan), 'ACCEPTANCE CRITERIA (the closed checklist — judge coverage against THIS, not an open-ended re-scan; qa-phase criteria are excluded and owned by the final QA step):')
const ENV_RULE = vplan.envSetup
  ? `ENV RULE: run these setup line(s) in EVERY shell before the commands: ${vplan.envSetup}\n`
  : ''
const KNOWN_GAPS_BLOCK = RUNBOOK_GAPS.length
  ? `\nKNOWN ENVIRONMENT GAPS (from the project runbook): ${JSON.stringify(RUNBOOK_GAPS)}\nWhen one of your gaps matches an entry, set knownGapId to its id and copy its class; accepted known gaps are settled — restate them via knownGapId, never re-argue them.\n`
  : ''
// v8: a validator must calibrate its instrument before trusting readings — a prior run judged
// screenshots from a headless runtime (uniform/empty frames) as if they were evidence.
const INSTRUMENT_RULE =
  `INSTRUMENT RULE: before judging ANY artifact as evidence, verify the instrument produced real signal — ` +
  `the file exists and is non-empty; a screenshot, OPENED and LOOKED AT, is not a uniform/black/placeholder frame; ` +
  `a junit/report actually contains the tests it claims ran; a log contains the run you triggered. ` +
  `Dead-instrument output is a GAP (class "environmental", exact reason, e.g. "headless runtime renders nothing") — it is NEVER evidence of pass OR fail.\n`
const GATE_CTX = `${SCOPE_BLOCK}\nProject validation commands (from discovery):\n${JSON.stringify(vplan)}\n${ENV_RULE}${KNOWN_GAPS_BLOCK}` +
  `TEN-MINUTE-EXPERIMENT RULE: before declaring any command impossible to run here, ATTEMPT it with the documented env applied — "can't run in this environment" is a hypothesis to disprove, not an assumption. Only a real attempted failure earns a gap.\n`
const runGate = (label, note) => ragent(
  `You are the validation GATE runner. ${NOTE}\n${GATE_CTX}\n${note || ''}` +
  `Run, in order, pasting REAL output excerpts (never mark passed without output): build; typecheck; lint; unit/integration tests.\n` +
  `For anything you cannot run (command absent, permission denied, fails to start), do NOT skip silently — record it in gaps with the exact reason. Report per command: ran? passed? evidence.`,
  { label, phase: 'Integrate', schema: VGATE_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
)

// 5a. Mechanical gate on the integrated feature branch. Light model: run commands, paste output.
let gate = await runGate('integrate-gate', '')
const gateFailures = ((gate && gate.commands) || []).filter((c) => c.ran && !c.passed)
  .map((c) => ({ title: `gate failure: ${c.name}`, severity: 'blocking', file: '', fixTarget: '', problem: c.evidence, evidence: c.evidence, fix: 'make this command pass' }))
gateFailures.forEach((f) => ledgerAdd('gate', '', f, 'open'))
if (gateFailures.length) log(`Integrate gate: ${gateFailures.length} failing command(s) — feeding the coordinated fixer`)

// 5b. ONE holistic reviewer, anchored to the ledger. Focus = the lens that actually produced
// blockers in v6 (concrete cross-file agreement) + whole-spec coverage at the seams.
if (crossTaskHints.length > 20) log(`Cross-task hints capped at 20 for the holistic prompt — ${crossTaskHints.length - 20} overflow hint(s) go straight to the punch list unadjudicated`)
const HINTS_BLOCK = crossTaskHints.length
  ? `\nUNVERIFIED cross-task findings routed here by per-task reviewers (adjudicate these FIRST — they were raised by a reviewer who could see the defect but whose fixer could not reach it):\n${crossTaskHints.slice(0, 20).map((h) => `- [from ${h.fromTask}] ${h.title} (${h.file}): ${h.problem}`).join('\n')}\n`
  : ''
const holReview = await ragent(
  `Holistic INTEGRATION review of the whole change (all tasks landed on the feature branch). ${NOTE}\n${SCOPE_BLOCK}\n` +
  // Routed findings are excluded from the ledger view here — they are this reviewer's WORK QUEUE
  // (HINTS_BLOCK below), and the anchor rule must not forbid re-raising them.
  `${ledgerBlock((e) => e.status !== 'routed-to-holistic')}${ANCHOR_RULE}\n` +
  `${RECALL_RULE}\nBlocking findings need exact evidence and a precise fixTarget. Terse.\n` +
  `FOCUS — three angles, in priority order:\n` +
  `1. ROUTED FINDINGS: adjudicate and (if real) re-raise each routed finding below with the correct fixTarget.\n` +
  `2. CONCRETE cross-file agreement: do shared constants/ids match across files (e.g. a fixture value vs a seed/DB value)? do imports match exports? do interface signatures and call sites agree? do data values that MUST match actually match? This is where silent cross-task bugs live — be concrete, not architectural. The gate results below tell you what already compiles/passes — do not re-derive what the compiler proved.\n` +
  `3. SPEC AT THE SEAMS: does the complete change satisfy the acceptance criteria ACROSS tasks — nothing missed where two tasks meet?\n` +
  `${HINTS_BLOCK}${TASK_CRITERIA}\n` +
  `Gate results (already run on this tree): ${JSON.stringify(((gate && gate.commands) || []).map((c) => ({ name: c.name, ran: c.ran, passed: c.passed })))}`,
  { label: 'holistic-review', phase: 'Integrate', schema: REVIEW_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' }
)
const holAll = (holReview && holReview.findings) || []
holAll.filter((f) => f.severity === 'minor').forEach((f) => {
  ledgerAdd('holistic', '', f, 'advisory')
  advisories.push({ where: 'holistic', title: f.title, file: f.file, fix: f.fix })
})
let holPairs = holAll.filter((f) => f.severity === 'blocking').map((f) => ({ f, e: ledgerAdd('holistic', '', f, 'open') }))
log(`Holistic review: ${holPairs.length} blocking raised`)
if (holPairs.length) {
  holPairs = await validateBatch(holPairs, 'holistic (integrated tree)', 'Integrate', 'validate:holistic', '')
}
// 5c. Coordinated fix: ONE fixer with global view gets review findings AND gate failures together.
let fixesRan = false
for (let cycle = 0; cycle < MAX_HOLISTIC_FIX; cycle++) {
  const gateFix = cycle === 0 ? gateFailures : []
  if (!holPairs.length && !gateFix.length) break
  if (lowBudget()) { log(`integrate: token budget low — ${holPairs.length} finding(s) left to the punch list`); break }
  await ragent(
    `You are the SINGLE coordinating fixer for cross-cutting findings — you have global view. ${NOTE}\n${SCOPE_BLOCK}\n` +
    `Resolve ALL of these findings COHERENTLY. For any shared value/contract, pick ONE canonical value and align every file to it (do not fix one side and leave the other). For gate failures, make the command pass — and if a failing test is STALE (asserts pre-change behaviour the spec deliberately changed), update the test to assert the spec's new behaviour, citing the spec. Keep tests green. Leave every change uncommitted — the integration-fixes commit step follows.\n\n` +
    `FINDINGS:\n${JSON.stringify([...holPairs.map((p) => p.f), ...gateFix])}`,
    { label: `holistic-fix:c${cycle}`, phase: 'Integrate', model: HEAVY_MODEL, agentType: 'general-purpose' }
  )
  fixesRan = true
  if (holPairs.length) holPairs = await recheckBatch(holPairs, 'Integrate', `recheck:holistic:c${cycle}`, '')
}
let holisticOpen = holPairs.map((p) => p.f)
log(`Integrate: ${holisticOpen.length} review finding(s) open after fix cycles`)

// 5d. Commit integration fixes, then RE-GATE (the re-run adjudicates the gate-failure fixes; a
// fix that broke something else must not slip into Validate on the strength of the FIRST gate).
let holisticCommit = ''
if (fixesRan && taskResults.some((r) => r.status !== 'blocked')) {
  holisticCommit = await serialize(() => ragent(
    `If the integrate phase changed any files, commit them as a single "integration fixes" commit on the current feature branch ("${scout.branch}" — NOT main). ${NOTE}\n` +
    `Stage only files changed since the last commit${(scout.dirtyFiles || []).length ? `, EXCLUDING these pre-existing dirty files: ${JSON.stringify(scout.dirtyFiles)}` : ''}. COMMIT MESSAGE RULE: no Claude/AI/co-authorship references. If nothing changed, report "no integration fixes needed". Do NOT push/merge/PR.`,
    { label: 'holistic-commit', phase: 'Integrate', model: REVIEW_MODEL, agentType: 'general-purpose' }
  )).then((t) => (typeof t === 'string' ? t.slice(0, 200) : ''))
}
if (fixesRan) {
  const regate = await runGate('re-gate', 'This is a RE-GATE: an earlier gate ran, then a fixer changed files. Re-run the full mechanical set against the CURRENT tree.\n')
  if (regate) gate = regate // latest state wins; a null re-gate keeps the original (its failures stand)
  else log('re-gate returned no result — original gate result stands')
}
// Gate-failure ledger entries: resolved by the re-gate, or still failing.
const finalCmdByName = new Map((((gate && gate.commands) || [])).map((c) => [(c.name || '').toLowerCase(), c]))
ledger.filter((e) => e.origin === 'gate' && e.status === 'open').forEach((e) => {
  const name = e.title.replace(/^gate failure: /, '').toLowerCase()
  const c = finalCmdByName.get(name)
  if (c && c.ran && c.passed) e.status = 'fixed'
})
const gateFailed = !gate || ((gate.commands || []).some((c) => c.ran && !c.passed))
if (gateFailed) log('Integrate gate still FAILING after fixes — e2e/soak will be skipped (recorded as gaps)')

// ===================== Phase 6: Validate (ACTUALLY USE THE THING; staged; evidence or block) =====================
phase('Validate')
const VAL_CTX = `${SCOPE_BLOCK}${TASK_CRITERIA}\nProject validation commands (from discovery):\n${JSON.stringify(vplan)}\n${ENV_RULE}${KNOWN_GAPS_BLOCK}${INSTRUMENT_RULE}` +
  `TEN-MINUTE-EXPERIMENT RULE: before declaring any command impossible to run here, ATTEMPT it with the documented env applied. Only a real attempted failure earns a gap.\n`

// 6a. Live e2e + visual artifacts. Strong model (drives the real app).
let e2e = null
if (!gateFailed) {
  e2e = await ragent(
    `You are the LIVE e2e executor. The gate (build/tests) is green; now PROVE the spec's behaviours by ACTUALLY USING THE THING — not by reading code (green mocked tests routinely hide real runtime bugs). ${NOTE}\n${VAL_CTX}\n` +
    `1. Bring up the app, apply the seed, run the e2e/UI suite so it CAPTURES ARTIFACTS (junit + screenshots + traces) under "${vplan.artifactsDir || 'the artifacts dir'}".\n` +
    `2. VISUAL: capture the visual/tooling output (screenshots / rendered frames / UI snapshots) per the discovered "visual" approach, into the artifacts dir.\n` +
    `Target the acceptance criteria above — each key behaviour should end up with an artifact. Shut the app down when done.\n` +
    `For anything you cannot run (missing credentials, stack won't start, no display), do NOT skip silently and do NOT defer to "human QA" — record it in gaps with the exact reason. Report per command: ran? passed? artifact path? evidence.`,
    { label: 'validate-e2e', phase: 'Validate', schema: VE2E_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' }
  )
}

// 6b. Bounded soak. Strong model. Runs after e2e (they share the app instance/ports).
let soak = null
if (!gateFailed) {
  soak = await ragent(
    `You are the SOAK runner. ${NOTE}\n${VAL_CTX}\n` +
    `Actually RUN the thing over time per the discovered "soak" approach and observe runtime invariants: resource/handle/connection counts steady, no leaked subscriptions/listeners, repeated transitions/reconnects clean. This catches the bug class unit tests miss. Record each invariant and whether it HELD, with real evidence. Shut everything down when done.\n` +
    `If a soak is genuinely impossible here, record it in gaps with the exact reason — a gap is a BLOCKING result, not a deferral.`,
    { label: 'validate-soak', phase: 'Validate', schema: VSOAK_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' }
  )
}

// Compose the validation result in plain code (deterministic; the model supplies evidence only).
const commands = [...((gate && gate.commands) || []), ...((e2e && e2e.commands) || [])]
const soakObservations = (soak && soak.soakObservations) || []
const reportedGaps = [
  ...((gate && gate.gaps) || []),
  ...((e2e && e2e.gaps) || []),
  ...((soak && soak.gaps) || []),
  ...(!gate ? [{ what: 'gate', why: 'gate agent returned no result', class: 'behavioural', knownGapId: '' }] : []),
  ...(gateFailed ? [{ what: 'e2e + soak', why: 'skipped: integrate gate failed', class: 'behavioural', knownGapId: '' }] : [
    ...(!e2e ? [{ what: 'e2e', why: 'e2e agent returned no result', class: 'behavioural', knownGapId: '' }] : []),
    ...(!soak ? [{ what: 'soak', why: 'soak agent returned no result', class: 'behavioural', knownGapId: '' }] : []),
  ]),
]
// A command reported ran:false is a gap even when the model forgot to write one — otherwise a
// never-executed test suite slips through to validated:true (couple the two deterministically).
const gapWhats = new Set(reportedGaps.map((g) => (g.what || '').toLowerCase()))
const validationGaps = [
  ...reportedGaps,
  ...commands.filter((c) => !c.ran && !gapWhats.has((c.name || '').toLowerCase()))
    .map((c) => ({ what: c.name, why: 'not run: ' + (c.evidence || 'no reason given'), class: 'environmental', knownGapId: '' })),
]
// v8: gaps matching an ACCEPTED runbook entry do not block validated:true — they are the
// environment's known shape, reported separately. Everything else (new, needs-fix, behavioural) blocks.
const acceptedIds = new Set(RUNBOOK_GAPS.filter((g) => g.status === 'accepted').map((g) => g.id))
const acceptedGaps = validationGaps.filter((g) => g.knownGapId && acceptedIds.has(g.knownGapId))
const blockingGaps = validationGaps.filter((g) => !(g.knownGapId && acceptedIds.has(g.knownGapId)))
const cmdFailures = commands.filter((c) => c.ran && !c.passed)
const soakFailures = soakObservations.filter((s) => !s.held)
const overall = cmdFailures.length ? 'failures' : (blockingGaps.length ? 'blocked-gaps' : 'all-green')
const validate = { commands, soakObservations, validationGaps, overall }

// 6c. Demonstration review: open the artifacts (incl. screenshots) and judge CORRECTNESS +
// COHERENCE — not mere presence. Strong model (judgement + vision). ONE retry on a null result.
// Judges TASK-phase criteria only; qa-phase criteria belong to prepare-qa. Anchored to the
// ledger's unresolved tail so it verifies the chain instead of re-hunting.
const DEMO_PROMPT =
  `You are the DEMONSTRATION reviewer. ${NOTE}\n${SCOPE_BLOCK}${TASK_CRITERIA}\n` +
  `${ledgerBlock((e) => e.status === 'open' || e.status === 'routed-to-holistic' || e.status === 'punted')}${ANCHOR_RULE}\n` +
  `Judge whether the built software DEMONSTRABLY does what the spec requires — "it does the thing, correctly and coherently", NOT "the code looks good" and NOT "something rendered". ` +
  `Inspect the validation artifacts under "${vplan.artifactsDir || 'the artifacts dir'}": parse the junit/test output AND OPEN THE SCREENSHOTS (use the Read tool on image files — you can view them) to confirm the key user-facing flows actually render AND behave correctly. ` +
  `${INSTRUMENT_RULE}` +
  `You have AUTHORITY to raise a BLOCKING finding when output is incorrect, broken, illegible, visually inconsistent, or fails to match the spec's intent — presence is not enough. ` +
  `Walk the acceptance criteria above: for any criterion with NO artifact proving it, either drive the running app to produce one, or record it as a BLOCKING finding. Cite specific artifact paths in your evidence.\n\n` +
  `Validation run result:\n${JSON.stringify(validate)}`
let demo = await ragent(DEMO_PROMPT, { label: 'demonstrate', phase: 'Validate', schema: DEMO_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' })
if (!demo) {
  log('demonstrate returned no result — one retry (a null demonstration forces validated:false)')
  demo = await ragent(DEMO_PROMPT, { label: 'demonstrate-retry', phase: 'Validate', schema: DEMO_SCHEMA, model: HEAVY_MODEL, agentType: 'general-purpose' })
}
const demoBlocking = ((demo && demo.findings) || []).filter((f) => f.severity === 'blocking')
demoBlocking.forEach((f) => ledgerAdd('demonstration', '', f, 'open'))
;((demo && demo.findings) || []).filter((f) => f.severity === 'minor').forEach((f) => {
  ledgerAdd('demonstration', '', f, 'advisory')
  advisories.push({ where: 'demonstration', title: f.title, file: f.artifact || '', fix: f.fix })
})
const verify = { discovery: vplan, run: validate, demonstration: demo }
log(`Validation: ${overall}; ${blockingGaps.length} blocking gap(s) (+${acceptedGaps.length} accepted-known); ${soakFailures.length} soak failure(s); ${demoBlocking.length} unproven-behaviour finding(s)`)

// ===================== Phase 7: Prepare for QA (no merge) =====================
phase('Prepare for QA')
// Mark still-open task findings as punted in the ledger (they live on in the punch list).
ledger.filter((e) => e.status === 'open').forEach((e) => { e.status = 'punted' })
// Punch list FIRST — the QA agent must receive it verbatim (it lives in workflow memory, not the
// repo; the agent cannot discover it on its own).
const openPunch = [
  ...(planFindingsUnresolved.length ? [{ task: '<plan-review>', status: 'unrevised', open: planFindingsUnresolved }] : []),
  // 'partial' is included even with open:[] — a task aborted mid-review/commit (late throw) may
  // carry zero findings yet still sit uncommitted; it must not vanish from the punch list.
  ...taskResults.filter((r) => (r.open && r.open.length) || r.status === 'blocked' || r.status === 'needs_context' || r.status === 'partial')
    .map((r) => ({ task: r.id, status: r.status, open: r.open || [], note: r.note || '' })),
  ...(holisticOpen.length ? [{ task: '<holistic>', status: 'partial', open: holisticOpen }] : []),
  ...(crossTaskHints.length > 20 ? [{ task: '<cross-task-hints>', status: 'unadjudicated', open: crossTaskHints.slice(20), note: 'overflow hints never shown to the integrate phase' }] : []),
  ...cmdFailures.map((c) => ({ task: '<command-failure>', status: 'blocked', open: [c] })),
  ...blockingGaps.map((g) => ({ task: '<validation-gap>', status: 'blocked', class: g.class, open: [g] })),
  ...soakFailures.map((s) => ({ task: '<soak-failure>', status: 'blocked', open: [s] })),
  ...(demoBlocking.length ? [{ task: '<unproven-behaviour>', status: 'blocked', open: demoBlocking }] : []),
  ...(!demo ? [{ task: '<demonstration>', status: 'blocked', open: [{ what: 'demonstration', why: 'demonstration reviewer returned no result — nothing was proven against the artifacts' }] }] : []),
]
const advisoriesCapped = advisories.slice(0, 40)
if (advisories.length > advisoriesCapped.length) log(`Advisories capped at 40 — ${advisories.length - advisoriesCapped.length} dropped from the QA prompt and return value`)
const ledgerStats = `findings chain: ${ledger.length} raised — ${ledger.filter((e) => e.status === 'fixed').length} fixed, ${ledger.filter((e) => e.status === 'refuted').length} refuted, ${ledger.filter((e) => e.status === 'advisory').length} advisory, ${ledger.filter((e) => e.status === 'punted').length} punted`
const qa = await ragent(
  `Prepare the branch for QA and OPEN THE PR. ${NOTE}\n${SCOPE_BLOCK}\n` +
  `The work has already been committed per-task (+ an integration-fixes commit) and LIVE-VALIDATED by actually using it (${ledgerStats}). Steps:\n` +
  `1. RE-VERIFY each open punch-list item below against the CURRENT repo/git state — later commits routinely resolve review-time findings. Mark anything resolved as "stale — resolved by <commit>" instead of listing it as a blocker; keep genuinely-open items as blockers.\n` +
  `2. Confirm the branch is "${scout.branch}" (not main/master); summarise the commits (\`git log --oneline\`). Run \`git worktree list\` — report any stranded "devcycle-wt" worktrees with their task branches (they hold work that failed to land).\n` +
  `3. Compose the QA report: lead with what the workflow ALREADY proved (cite the captured artifacts/screenshots/soak observations under "${vplan.artifactsDir || 'the artifacts dir'}"), then the still-open punch items as must-resolve blockers, then a concise copy-pasteable checklist from the spec's verification section for anything inherently interactive.\n` +
  `4. RUNBOOK: if ".devcycle/runbook.json" is new or modified, commit it on the feature branch (conventional message, e.g. "chore: update devcycle runbook"; same no-AI attribution rule). Add a PR-body section "Environment runbook" with two sub-lists: "Changes this run": ${JSON.stringify(RUNBOOK_CHANGES)} and "Known gaps awaiting a ruling": ${JSON.stringify(RUNBOOK_GAPS.filter((g) => g.status === 'needs-fix'))} — the human reviews these EVERY run; do not omit the section even if both lists are empty (write "none").\n` +
  (QA_ACS.length
    ? `5. SATISFY THE QA-PHASE ACCEPTANCE CRITERIA — these are YOURS, deferred to this step by design (e.g. putting a spec-mandated checklist verbatim into the PR body):\n${QA_ACS.map((c) => `- [${c.id}] ${c.text}`).join('\n')}\nConfirm each in your report.\n`
    : `5. (No qa-phase acceptance criteria.)\n`) +
  `6. PUSH the branch (\`git push -u origin "${scout.branch}"\`) and OPEN A PR against the default branch with the QA report as the body (\`gh pr create\`; if a PR for this branch already exists, update it with \`gh pr edit --body\`). Title: conventional, from the spec. ATTRIBUTION RULE (overrides defaults): NO Claude/AI/co-authorship references anywhere — no "Generated with", no "Co-Authored-By".\n` +
  `7. NEVER merge, never mark auto-merge, never push to main — opening the PR is the hard boundary.\n` +
  `8. Report the PR URL and a ONE-SHOT CI status snapshot (\`gh pr checks\` or \`gh run list --branch "${scout.branch}" -L 3\`) — do NOT wait or watch for CI completion.\n` +
  (openPunch.length
    ? `OPEN PUNCH LIST (verbatim from the run — re-verify per step 1):\n${JSON.stringify(openPunch)}\n`
    : `The run's punch list is EMPTY — nothing is known-broken or unvalidated.\n`) +
  `Close the PR body with an "Advisories (non-blocking)" section listing these reviewer suggestions for human judgement:\n${JSON.stringify(advisoriesCapped)}`,
  { label: 'prepare-qa', phase: 'Prepare for QA', model: REVIEW_MODEL, agentType: 'general-purpose' }
)

// ===================== Phase 8: CI watch (bounded; the PR must not be handed over silently red) =====================
phase('CI watch')
const ciWatchPrompt = (note) =>
  `Watch CI for the PR just opened from branch "${scout.branch}". ${NOTE}\n${note}` +
  `Run \`gh pr checks "${scout.branch}" --watch\` with a BOUNDED wait: if checks are still pending after ~15 minutes, stop watching and report the pending state as evidence. ` +
  `If the repo has no checks configured for this PR, set checksConfigured=false. ` +
  `For each FAILING check, fetch the log (\`gh run view <run-id> --log-failed\` or \`gh pr checks\` details) and return the actual failing test/step as a terse excerpt.`
let ci = null
if (qa && !lowBudget()) {
  ci = await ragent(ciWatchPrompt(''), { label: 'ci-watch', phase: 'CI watch', schema: CI_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' })
  if (ci && ci.checksConfigured && !ci.allPassed && (ci.failures || []).length && !lowBudget()) {
    ci.failures.forEach((f) => ledgerAdd('ci', '', { title: `CI failure: ${f.name}`, severity: 'blocking', problem: f.excerpt, fix: 'make this check pass' }, 'open'))
    await ragent(
      `Fix the failing CI checks on branch "${scout.branch}" — ONE bounded attempt. ${NOTE}\n${SCOPE_BLOCK}\n` +
      `FAILURES:\n${JSON.stringify(ci.failures)}\n` +
      `Reproduce locally where possible and fix the ROOT CAUSE. If a failing test is STALE (asserts pre-change behaviour the spec deliberately changed), update it to assert the spec's new behaviour, citing the spec. Run the relevant local suite green, commit (conventional message; ATTRIBUTION RULE: no Claude/AI/co-authorship references), push to the SAME branch, and add a one-line PR comment (\`gh pr comment\`) saying what the CI fix was. Never merge; never push to main.`,
      { label: 'ci-fix', phase: 'CI watch', model: HEAVY_MODEL, agentType: 'general-purpose' }
    )
    const re = await ragent(ciWatchPrompt('This is a RE-WATCH after a fix was pushed — observe the NEW run triggered by the push, not the old one.\n'), { label: 'ci-rewatch', phase: 'CI watch', schema: CI_SCHEMA, model: REVIEW_MODEL, agentType: 'general-purpose' })
    if (re) ci = re
    if (ci && ci.allPassed) ledger.filter((e) => e.origin === 'ci' && e.status === 'open').forEach((e) => { e.status = 'fixed' })
  }
}
const ciRed = !!(ci && ci.checksConfigured && !ci.allPassed)
if (ciRed) log(`CI watch: PR checks still failing after the bounded fix — surfaced on the punch list`)
if (ciRed) openPunch.push({ task: '<ci>', status: 'blocked', class: 'behavioural', open: (ci.failures || []) })

const validated = overall === 'all-green'
  && !!demo // a null demonstration reviewer means nothing was proven
  && !blockingGaps.length && !soakFailures.length && !demoBlocking.length
  && !holisticOpen.length && !planFindingsUnresolved.length
  && taskResults.every((r) => r.status === 'done' || r.status === 'done_with_concerns')
  && !ciRed

return {
  specPath: SPEC_PATH,
  branch: scout.branch,
  planOverview: plan.overview,
  planDocPath: plan.planDocPath,
  acceptanceCriteria: plan.acceptanceCriteria || [],
  qaCriteria: QA_ACS,
  sharedContracts: plan.sharedContracts || [],
  waves,
  scheduleNotes: overlaps,
  isolatedTasks: [...isoSet],
  taskResults: taskResults.map((r) => ({ id: r.id, status: r.status, testOutcome: r.testOutcome || '', openCount: (r.open || []).length, commit: r.commit || '' })),
  holisticCommit,
  validated, // true only when the real run is green, the soak held, every task landed, and nothing was left unvalidated/unproven
  artifactsDir: vplan && vplan.artifactsDir,
  runbook: { knownGaps: RUNBOOK_GAPS, changes: RUNBOOK_CHANGES }, // CALLER: surface `changes` and any needs-fix gaps to the human EVERY run
  openPunchList: openPunch,
  environmentGaps: acceptedGaps, // accepted runbook gaps observed this run — reported, not blocking
  advisories: advisoriesCapped,
  ledger: ledger.slice(0, 150), // the full findings chain with final statuses
  verify,
  qa,
  ci, // post-PR CI watch result (null = not observed: no qa, budget floor, or agent died)
}
