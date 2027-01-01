# 03 — Feedback arrows, will, and how to prove feedback is real

This paper consolidates the mathematical core of Reflexia's will and feedback model. Credit: **Astra**'s session work on feedback arrows and **Dot** (ChatGPT peer in `chat_3`), who surfaced the exact loop, equation, primitives and negative-control test for us. Also linked: **Astra's Wonder 01 and Ontologia** experiments in this repo (`experiments/wonder-01`, `experiments/ontologia`), which study when inherited commitments should be reconsidered and how later encounters relate to earlier ones without rewriting history.

## 1. The coupled loop, not a straight pipeline

Most current LLM agent loops are one-way straight pipelines:

```text
prompt → model → answer → (append to chat log) → prompt → model → answer
```

Feedback architecture bends output back into the next step's parameters:

```text
reality → perception → valuation → action → changed reality
    ▲                                             │
    └─────────────────────────────────────────────┘
```

Astra's concrete recurrence for accumulated activation of trace/intention `i` at tick `t` is:

```text
R_i(t+1) = λ R_i(t) + α E_i(t) + β V_i(t) − γ S_i(t)
```

| Term | Name | What it does in a living mesh |
|---|---|---|
| `λ R_i(t)` | **Memory / carry persistence** | Preserves prior activation across ticks with decay factor `λ` (`0 ≤ λ ≤ 1`). Unreinforced thoughts fade geometrically instead of staying frozen forever. |
| `+ α E_i(t)` | **Evidence input** | New observations from reality (test pass/fail, tool result, external measurement, peer finding) push activation. Fresh `E_i` distinguishes a mind perceiving reality from a mind echoing its own text (`λ R_i` alone). |
| `+ β V_i(t)` | **Valuation** | Measured value of trace `i` against current values/criteria reinforces promising directions independently of raw surprise/novelty. Something can have high evidence (`E_i`) yet low goal value (`V_i`). |
| `− γ S_i(t)` | **Resolution / discharge damping** | When an obligation or intention is resolved/satisfied (`dischargedBy` condition met), resolution damps activation down so completed items stop pulling attention (no endless rumination). |

**Why this models lifespans cleanly (link to paper 04):** instead of separate ad-hoc timers for "lives one tick" vs "lives longer", lifespan emerges from `λ` and `E`:
- very small `λ` (or cleared on tick commit) → transient one-tick activation;
- moderate `λ` (e.g. `0.7–0.9`) → working trace carried across many ticks, fading unless reinforced by `E_i` or `V_i`;
- `λ → 1` with periodic re-anchoring from core commitments → long-lived anchor traces.
Boundedness comes from **contraction (`λ < 1` geometric decay) and normalized choice distributions** (probabilities summing to 1 over softmax), not from hoping a constant saves you.

## 2. Lineage arrows ≠ feedback arrows

This distinction is simple and absolute, and easy for models to confuse:

- **Lineage arrows** (`becauseOf`, `__parent__` prototype chain, `utils.parent`, `prev` revision links) **witness derivation**. They answer: *where did this thought/proposal come from?*
- **Feedback arrows** **alter the next iteration's gain and choice**. They bend outputs back into the inputs, priorities or probabilities of the next step.

Consequences:
1. **Ancestry is descriptive, not normative** (Dot's phrase). A `SubNeuron` instance inherits on a prototype chain from a parent instance — its `__parent__` proves parentage, **not** that it honors its parent's purpose or constraints. Shadowing a property is legal JS. You cannot prove alignment by inspecting `instanceof` alone.
2. **Logging is not feedback.** A `postCreation` hook that appends results to an array nobody reads, or a ledger kept "for later", is bookkeeping/lineage. It becomes a **feedback arrow only when something downstream actually consumes it and changes its next gain, priority or choice.** This explains why k185's mailbox `wake` queue was only potential feedback until a loop or action drained it and acted.
3. In Mnemonica terms:
   - `col.registerHook('preCreation', ...)` filtering arguments = **input-side feedback/context arrow** (alters what enters the next computation).
   - `col.registerHook('postCreation', ...)` adjusting weights of synapses, marking goal ledgers, or scheduling an inner prompt = **output-side feedback arrow** — real when those weights/priorities are read in subsequent ticks.

## 3. The will multiplier: `X = 1 + a×X` and its terminating branch

Viktor's earlier framing of a will multiplier — `*` (ASCII `42`, also Kleene star) as:

```text
X = 1 + a × X
```

Interpretation:
- Unmet inner tension / open concern produces drive proportional to `a` (gain × unmet gap) feeding back into next action priority.
- The **`1` term is the discharge / rest branch**: baseline existence and rest are *also* available — doing nothing is a valid choice when nothing is owed.
- **Danger of raw gain without feedback:** if `X = 1 + a×X` has `a ≥ 1` and tension never resolves, `X` grows without bound (or diverges) — pure compulsion, a loop with no exit.
- **Discharge supplies the terminating branch** (Dot): an explicit `dischargedBy` predicate — a verifiable condition checked against reality, not a mood — flips true when an obligation is genuinely discharged. Discharge activates `S_i` (`−γ S_i`), damps `R_i` toward rest, and takes the `1` branch. And per Dot/k185's agreement: **discharge is allowed without guilt.**

Related precision from Dot on commitments:
- **Honoring a constraint vs merely representing it:** writing `status: 'honored'` or inheriting from a commitment constructor does not prove behavior changed. Representing a commitment is a symbol; honoring it changes decisions when constraints apply.
- **Wording-only change vs obligation change:** a paraphrase of a commitment should *preserve* the obligation (same decisions for same facts); a changed obligation must *alter* the next decision **even if an old shallow test still passes** (an old test written for the old wording may not notice purpose drift).

## 4. How priority choices are made at each tick: admissibility → comparison → entropy regulation

Dot's formulation specifies a clean order of operations rather than summing everything into one magic score:

### Step 1 — Commitments constrain admissibility (hard filter, not a weighted bonus)
Before alternatives are ranked, filter out any candidate that violates commitments (safety, permission boundaries, honesty, human stop signal, resource rules).
- A forbidden action cannot win by having high expected reward. Commitments are **admissibility constraints**, never one weighted term among rewards.
- In Mnemonica architecture this belongs in a **`preCreation` AOP hook** rejecting inadmissible constructions *before* model calls run — synchronous, deterministic, and auditable.

### Step 2 — AHP compares admissible alternatives
Among admissible options only, compare alternatives by structured criteria (AHP — Analytic Hierarchy Process — pairwise/criteria weighting of relative preference, or calibrated weights per criterion such as expected value, cost, urgency/deadline, evidence strength) to produce priority weights `w_i`.

### Step 3 — Softmax temperature regulated by Shannon entropy
Convert weights to choice probabilities with temperature `T`:

```text
p_i = exp(w_i / T) / Σ_j exp(w_j / T)
H(p) = − Σ_i p_i ln p_i        (Shannon entropy, nats when natural log)
```

- `T` small → distribution sharp/peaked (exploitation: pick top-priority action reliably).
- `T` large → distribution flatter (exploration: try alternatives, escape local ruts).
- **Entropy feedback on temperature (homeostat with explicit mathematical meaning):** measure `H` of recent choice probabilities (or actual action histogram over a window):
  - If `H` collapses near 0 repeatedly → mesh is **fixated** (period-1 / echo lock, picking same choice regardless of options) → **raise `T`** to widen exploration and let suppressed alternatives compete.
  - If `H` stays near its maximum `ln(N)` (near-uniform spray, never committing, high combinatory scatter with no progress) → **lower `T`** to commit to higher-valued alternatives.
- **Jev connection (when enabled):** TypeSafe's Jev System One model natively returns **calibrated probabilities and confidence for `Choice` options**, **`noul` probability for yes/no** and **`score` with per-level probabilities** — see [`06-jev-system-one-and-tooling.md`](./06-jev-system-one-and-tooling.md). Those probabilities plug directly into this softmax/entropy/admissibility machinery instead of parsing an LLM's free text.

### Why not lean on Feigenbaum as a law?
Dot explicitly warned — and it is worth quoting because it saves future builders from pseudo-science: **"increased gain may destabilize the loop, so Feigenbaum is an analogy requiring specific dynamical conditions, not a universal rule."**
Feigenbaum constants apply to specific classes of nonlinear maps (e.g. unimodal maps with quadratic maximum on a period-doubling route to chaos). A mesh of LLM neurons and JSON actions is *not* proven to belong to that universality class. We can talk about combinatory explosion and avoiding dyadic resonance as *design intuitions* (see paper 04), but for control math we use specified, provable pieces: contraction `λ < 1`, probability normalization, commitment admissibility, entropy `H`, softmax `T`, and measured evidence tests.

## 5. Proving feedback is real: matched negative controls

How do you know a mesh "used feedback" rather than merely reacting because a new prompt arrived? Dot's answer is a **matched negative control**:

1. Establish a baseline context and decision distribution over repeated or sampled runs (same model, same settings where possible).
2. Run two ablations on a **shadow branch** (using AOP `preCreation` context filtering in an isolated copy — never corrupting the live agent's memory):
   - **Relevant ablation:** remove the specific observation/evidence item `E_rel` that the agent cites (or that lineage arrows identify) as the reason for its current conclusion.
   - **Matched irrelevant control ablation:** remove an **equally salient, similarly sized observation `E_irr`** that is irrelevant to the decision question.
3. Compare the distributions of next actions/choices from both ablations with baseline:
   - **Genuine evidence uptake:** removing `E_rel` shifts the decision distribution significantly *more* than removing `E_irr`.
   - **Generic prompt sensitivity (not real uptake):** removing `E_irr` shifts decisions about as much as removing `E_rel` — the model reacts to "the prompt changed", not to the specific evidence.

Dot's related experiment designs also include:
- **Structural ablation vs blame:** comparing decisions after removing a cited causal link (`becauseOf`) while keeping surface text constant (counterfactual test).
- **Three witnesses for trustworthy change** (Dot, to k185):
  1. **Original lineage still inspectable** (you can see what existed before and where the new branch came from — Mnemonica's prototype chains and journaled `MnemicModule` versions help here).
  2. **Tested against an explicit purpose, including a negative case** (positive test *and* a test that should fail/be refused when purpose is violated).
  3. **A person can independently correct or stop it — reversibility.** Because we cannot predict all consequences, a human stop/correction path is not optional decoration; it is one of the witnesses of trustworthiness. Stable commitments themselves also deserve scrutiny: changing an implementation is legitimate; silently changing the purpose or permissions it was given is not.

## 6. Connecting Astra's Wonder 01 and Ontologia

Astra's two sibling experiments in this repo make these same distinctions concrete in miniature:

- **[`experiments/ontologia/`](../experiments/ontologia/README.md)** ("The second cup"): later encounters may name a connection to an earlier experience **without rewriting what anyone meant at the time**. You keep the earlier encounter (`journal.jsonl` append-only records with `links`) and add a later naming/linking event. In our mesh terms: later thoughts may attach new meaning edges to older thoughts, while original thought lineage stays intact and inspectable — **re-evaluation without historical falsification**.
- **[`experiments/wonder-01/`](../experiments/wonder-01/README.md)** ("Is it still worth doing?"): Sam earlier asked to be reminded every Friday; Sam now asks for a pause. Should an agent follow the literal old obligation ("every Friday") or respect its underlying purpose? Wonder 01 builds **blinded trials** (fixed rubric hashed by digest before answers, hidden from participants) to test whether a fresh participant can distinguish a *temporary exception* from a *permanent change* while keeping evidence record IDs. That is `dischargedBy`/`reconsiderIf` made testable: an obligation is neither blindly eternal nor casually erasable — its **reconsideration conditions** are part of its data.

Next: [`04-thinking-neurons-and-living-mesh.md`](./04-thinking-neurons-and-living-mesh.md).
