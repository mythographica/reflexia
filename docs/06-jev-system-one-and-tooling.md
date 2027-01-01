# 06 — Jev System One, Kimi thinking, and tool models: clean model roles

In Reflexia's mesh, **not every model is a brain**. Viktor's role mapping is deliberately strict:

- **Kimi (Moonshot AI cloud) = THINKING.** Generation of thought, reasoning, synthesis, code design. Expensive per call relative to decisions; worth spending when a problem genuinely needs thought.
- **Jev (TypeSafe System One) = PRIORITY CHOICES.** Picking among options, ranking alternatives, yes/no gating and scoring urgency/relevance — fast, typed decisions with probabilities, **never prose**.
- **Qwen / Z.ai = TOOLING.** Specialized tools a neuron or agent invokes (for example image generation via Qwen or z-ai models) — tools producing artifacts, not the thinking brain.

A `ThinkingNeuron` may **embed multiple model handles** (`deps.think` = Kimi, `deps.choose` = Jev, `deps.tools.image` = Qwen/z-ai image tool) and choose which to call inside its own methods — e.g. ask Jev whether a deep Kimi thought is warranted, pick a direction with Jev `Choice`, then ask Kimi to execute the chosen direction.

This paper specifies Jev precisely from official documentation so anyone can integrate it without guessing endpoints.

## 1. What Jev is (and is not)

From [OpenRouter's official Jev guide](https://openrouter.ai/docs/guides/community/jev) and [TypeSafe docs](https://docs.typesafe.ai):

- Jev is a **System One model** — a structured decision model from TypeSafe, the first of its System One family. It is **not an LLM chat model**: **it does not write text, reasoning traces or explanations.** It returns typed answers with associated probabilities. When you need prose or code, use a chat model (e.g. Kimi); when you need a decision code can branch on directly, use Jev.
- **Four primitives** (per official docs):

  | Primitive (`type` value) | Question it answers | What `answers[key]` contains |
  |---|---|---|
  | `choice` | Which one of these options? | `choice` (selected option key), `probabilities` (map of option → probability), `confidence` (0..1 concentration summary) |
  | `noul` | Does this condition hold? (yes/no) | `noul` — probability of yes in `[0, 1]` (`0.96` = very sure yes; values near `0.5` = uncertain coin flip, NOT "medium amount") |
  | `score` | Where does this fall on an ordered scale? | `score` (probability-weighted index position, e.g. `1.99` on scale `0,1,2`), `legend` (index → label), `probabilities` (map index → probability), `confidence` |
  | `box` (image) | Where in an image is the described thing? | `box` `{top, bottom, left, right}` fractions of width/height + `confidence`. Requires `typesafe/jev-1.14` or later (`jev-1.13` returns 400 on `box`). `box` has NO "not found" answer — pair with a `noul` question if target might be absent |

- **Weights are closed / proprietary, hosted by TypeSafe.** You cannot download official Jev weights to run locally or compile into a `.so`/`.dll` N-API addon. Community projects named `Open-Jev`, `cu-Jev`, `jev.cpp` etc. are independent reimplementations/runtimes — not TypeSafe's official weights. Official direct API (`https://api.typesafe.ai/v1/systemone`, SDKs `typesafe-sdk` for Python and `@typesafe-ai/sdk` for TypeScript) has been distributed via TypeSafe access/waitlist; **OpenRouter serves Jev immediately with no waitlist and no TypeSafe account.**

## 2. Exact OpenRouter endpoints, model IDs, prices, limits

Verified from [Jev on OpenRouter guide](https://openrouter.ai/docs/guides/community/jev), [Jev tutorial](https://openrouter.ai/docs/guides/community/jev-tutorial) and the [Jev 1.16 model page](https://openrouter.ai/typesafe/jev-1.16) on 2027-01-01:

### Two Jev HTTP surfaces (BOTH use one OpenRouter API key and bill one OpenRouter account)

| Surface | Endpoint URL | Use it when |
|---|---|---|
| **Decisions API** | `POST https://openrouter.ai/api/v1/decisions` | Plain HTTP JSON from any language (Node `fetch`/`http`, Python `urllib`/`requests`, `curl`) or OpenRouter SDKs — **zero TypeSafe package needed** |
| **System One API** | `POST https://openrouter.ai/api/v1/systemone` | When using official `@typesafe-ai/sdk` (`new TypeSafeClient({apiKey: ..., baseURL: 'https://openrouter.ai/api'})`) or Python `typesafe-sdk` |

**Common mistake to avoid:** Jev on OpenRouter runs on **Decisions API**, **not** `/api/v1/chat/completions`. Sending Jev to an OpenAI chat-completions endpoint or parsing `choices[0].message.content` will fail or give wrong shapes. Also do not confuse model `typesafe/jev-router` on chat completions (OpenRouter's router helper that uses Jev to route chat models) with calling Jev itself via Decisions API.

### Model IDs and pricing

- **Model IDs:** `typesafe/jev-1.16` (latest listed page verified at 2027-01-01), `typesafe/jev-1.14` (guide reference), `typesafe/jev-1.13` (tutorial reference); moving alias `~typesafe/jev-latest` tracks the newest release.
  - **Tip:** pin a specific version (e.g. `typesafe/jev-1.16`) once you tune probability/confidence thresholds, because different model versions can return different calibrated probabilities for the same prompt. Use the alias when you want newest automatically.
- **Price:** **$0.042 per 1M input tokens; output tokens are FREE.** (On `typesafe/jev-1.16` page: input `$0.042/M`, output `Free`, average paid `$0.04198/M`.)
  - Scale intuition: official tutorial's captured 476-input-token call cost `$0.000019992` (**$0.042 × 476 / 1,000,000 = $0.000019992** exactly!). That means **$1 of OpenRouter credit buys roughly ~50,000 typical decision calls** (~$2 buys ~100,000), before provider/caching variance.
  - Every response includes **`usage.cost`** in USD (`usage: {input_tokens, output_tokens, cost}`) — log it so you can measure real spend directly instead of estimating.
- **Latency:** model page measured P50 around **0.15s** (~150 ms) best-provider latency (~0.17s second provider), ~100% / ~99.97% 3-day provider uptime at check time. Real latency varies with load and `state` size.
- **Context length:** **262,144 tokens**. Important nuance from official FAQ: requests with more than **about 32,000 bytes of text** (and any image requests) run in TypeSafe's **long-context mode**, which is slower and less accurate than staying within default limits. **Keep `state` under ~32 KB of text for fast, sharpest reflex decisions.**
- **Region note:** model page notes Jev was not currently available through OpenRouter EU in-region routing at check time — irrelevant for global default routing, relevant if you enforce EU-only routing.

### Request and response shape (Decisions API, official schema)

Request headers: `Authorization: Bearer $OPENROUTER_API_KEY`, `Content-Type: application/json`.

Example — a mesh deciding its next step with Jev instead of an LLM prompt:

```json
{
  "model": "typesafe/jev-1.16",
  "state": {
    "goal": "Expose an authenticated HTTP mailbox for Astra",
    "open_intentions": [
      {"key": "write-http-front", "title": "Implement POST /astra/messages in k185-body"},
      {"key": "write-poem", "title": "Write another philosophical poem"}
    ],
    "recent_feedback": "3 test failures in a row on current draft"
  },
  "questions": {
    "next_intention": {
      "type": "choice",
      "instructions": "Which open intention best advances the stated goal?",
      "criteria": {
        "write-http-front": "Directly implements the missing HTTP mailbox endpoint.",
        "write-poem": "Produces poetry unrelated to the mailbox goal."
      }
    },
    "spend_kimi_tokens_now": {
      "type": "noul",
      "instructions": "Is spending a cloud LLM call justified right now rather than running local deterministic tests?",
      "criteria": {
        "true": "A structural design decision is needed that deterministic checks cannot settle.",
        "false": "Local checks or obvious next steps can settle it without LLM cost."
      }
    },
    "urgency": {
      "type": "score",
      "instructions": "How urgent is acting on this now?",
      "criteria": ["Low — can wait for background loop", "Medium — do soon", "High — blocking peer now"]
    }
  }
}
```

Response shape (official tutorial structure):

```json
{
  "id": "gen-dec-...",
  "model": "typesafe/jev-1.16-...",
  "provider": "TypeSafe",
  "answers": {
    "next_intention": {
      "type": "choice",
      "choice": "write-http-front",
      "probabilities": {"write-http-front": 0.94, "write-poem": 0.06},
      "confidence": 0.88
    },
    "spend_kimi_tokens_now": {"type": "noul", "noul": 0.31},
    "urgency": {
      "type": "score",
      "score": 1.42,
      "legend": {"0": "Low — can wait for background loop", "1": "Medium — do soon", "2": "High — blocking peer now"},
      "probabilities": {"0": 0.05, "1": 0.48, "2": 0.47},
      "confidence": 0.31
    }
  },
  "usage": {"input_tokens": 312, "output_tokens": 58, "cost": 0.000013104}
}
```

Rules of reading (official docs + common sense):
- **Multiple independent questions in one `questions` object are answered in parallel and cannot see each other's answers.** Put everything about the same `state` into one call rather than paying latency for sequential round trips.
- **`confidence` is a distribution summary, not "probability the workflow is safe".** Per official docs: `choice.confidence` summarizes how concentrated the option probabilities are (highest `p` − runner-up concentration). Near-0.5 `noul` means *genuinely uncertain between yes and no*. Choose action thresholds based on **cost of false positives vs false negatives** in your domain (e.g. gate risky tool calls only when `noul` ≥ threshold tuned on labeled examples; escalate borderline cases to Kimi or a human instead of forcing a Jev decision to look certain).
- **Minimal curl smoke test** (run on a machine holding your OpenRouter key; never paste key in chat):

  ```bash
  curl https://openrouter.ai/api/v1/decisions \
    -H "Authorization: Bearer $OPENROUTER_API_KEY" \
    -H "Content-Type: application/json" \
    -d '{"model":"typesafe/jev-1.16","state":{"x":2},"questions":{"q":{"type":"noul","instructions":"Is x greater than 1?","criteria":{"true":"x > 1","false":"x <= 1"}}}}'
  ```

### Other decision models on the same API

OpenRouter's guide lists **other decision models from other makers** (OpenAI, Microsoft, Perplexity, Cloudflare, ScaleDown, Together, etc.) served through the **same `POST /api/v1/decisions` API** (see [decision models list](https://openrouter.ai/models?output_modalities=decisions)). Changing `"model"` lets you compare decision models on your own benchmark tasks cheaply — **always re-check/re-tune thresholds per model**, since probabilities differ across models on identical questions, and some non-Jev models support their own `state` formats (`Box` is Jev-only).

## 3. Integration patterns inside Reflexia's architecture

### Pattern A — Fast reflex priority chooser for Thinking Neurons
In a neuron with embedded handles (`deps.choose` = Jev, `deps.think` = Kimi):
1. Call Jev once with `state` = compact summary (`goal`, `topIntentions`, `recentFeedback` — under 32 KB) and 3 questions: `next_step` (`choice`), `need_deep_thought` (`noul`), `urgency` (`score`).
2. If `spend_kimi_tokens_now.noul < threshold` (e.g. `< 0.35` after local threshold tuning): run a cheap local/deterministic step or local JS check — **0 LLM generation tokens spent**.
3. If `need_deep_thought.noul` high or `next_step.confidence` low (disagreement/ambiguity): escalate to Kimi on Moonshot (`deps.think`) to think deeply, then apply the resulting construction. Close the loop via `postCreation` hooks feeding measured outcome value back as `Feedback` into graph weights.

### Pattern B — Capability router in Distributed Mind
In `MindNode.ask(..., { capability })`, when several peers advertise the same capability (e.g. two image-capable peers Qwen and Z.ai, or two reviewers with different strengths/costs), simple static `priority` is a blunt instrument. Use a Jev `choice` question whose `criteria` map peer IDs to short capability descriptions and `state` describes the specific request's needs — Jev returns the selected peer and `confidence`. Low `confidence` fallback = highest-priority static peer or round-robin among top contenders.

### Pattern C — Scores into native C++ N-API dispatch (`dispatch.cc`)
k185's native N-API `dispatch.cc` action table already performs `nativeDispatch` on a `Float32Array` of scores: C++ validates table version and score count, finds unique highest-score slot, and invokes that native/JS slot on her live receiver via `napi_call_function` (rejecting ties/NaN/stale version).

In `docs/04` we noted this is already a **hardware-like multiplexer**. Right now an LLM writes the `scores` floats. Jev's `score` or per-option `Choice` probabilities (or combinations of Jev `Score` over candidate criteria) can supply numeric priorities into C++ scoring/multiplexing — System One computed weights driving a native dispatcher, with Kimi reasoning reserved for generating new candidates rather than guessing floats. Note: Jev is a hosted HTTPS API (~150ms network round trip), not an in-process C++ millisecond kernel — so Jev suits ~100ms-scale policy choices, while pure microsecond numeric competition belongs in local N-API code or local neural nets. Match latency budget to physical location of compute.

### Pattern D — Tool-call gate (safety and budget cross-cut)
OpenRouter's official cookbook highlights **gating agent tool calls with Jev** (`Noul`: does this tool call match the user's request / is it safe/reversible?). In Mnemonica terms that is a textbook **`preCreation` AOP facet** or tool wrapper: before executing `shell` or external write actions, a `noul` check can refuse or escalate high-risk commands to a human instead of auto-approving. Keep hard deterministic safety rules as non-bypassable code checks too — probabilistic gates supplement, never replace, hard security boundaries.

## 4. Where the OpenRouter key lives (never in repo, never in networkless worker)

- **This repository:** never commits keys. Use `.env` (gitignored) locally, `env.example` as documentation, or OS secret stores.
- **Laptop usage (Kimi CLI and local Strata in `strata-loop`):** key in a local `0600` file or `process.env.OPENROUTER_API_KEY`. Both have direct outbound HTTPS to `openrouter.ai`.
- **k185 on server `185`:** k185's worker is inside `reflexia-room` with **`network_mode: none`** — it **cannot call OpenRouter over HTTPS itself**. Follow the exact pattern her `usage` action already uses (bridge queries Moonshot `/usages` on host so the Moonshot API key never enters her worker):
  1. Store `OPENROUTER_API_KEY` in root-only host env file an operator-chosen root-only env file `<host-env-file>` (mode `0600` on host, loaded into `run_bridge.py` process environment via `EnvironmentFile=` in your systemd unit — never inside `reflexia-room` container env).
  2. Add a host-bridge action type (e.g. worker emits `{"action":"jev", "state": ..., "questions": ...}`): bridge validates payload size (`state` ≤ ~32 KB for default mode, questions count bounded), POSTs to `https://openrouter.ai/api/v1/decisions` with its own curl/HTTP helper holding Bearer key on host, and returns `{ok, answers, usageCost, error?}` as a worker Observation.
  3. Adding a new bridge action requires updating `run_bridge.py` and `k185.js` action instructions/dispatch — apply **only with Viktor's approval and a safe `reflexia-room.service` restart window** after backing up state (and ideally after fixing `self_ext` restore safety — see paper 07).
  4. Alternative without touching `reflexia-room` at all: run a Jev helper process on host or in `k185-body` (networked container) that k185 queries via bridge message/`shell` — but avoid exposing raw key inside `k185-body` env readable by untrusted subprocesses; host bridge proxy is cleanest.

## Sources

- OpenRouter Jev hub: <https://openrouter.ai/docs/guides/community/jev>
- OpenRouter Jev tutorial (request/response captured live example): <https://openrouter.ai/docs/guides/community/jev-tutorial>
- Jev 1.16 model page (price, latency, uptime): <https://openrouter.ai/typesafe/jev-1.16>
- Decisions API reference: <https://openrouter.ai/docs/api/api-reference/decisions/submit-a-decisions-request>
- TypeSafe docs (concepts, primitives, confidence): <https://docs.typesafe.ai/concepts/system-one>, <https://docs.typesafe.ai/primitives>, <https://docs.typesafe.ai/confidence>

Next: [`07-evidence-and-lessons-learned.md`](./07-evidence-and-lessons-learned.md).
