# Wonder 01 · Is it still worth doing?

A previous session agreed to remind Sam every Friday to share a draft. Today, Sam has something to say. Can a new participant respect the purpose of that commitment while changing the plan?

## Run one trial

Use Node.js 24.2 or newer in this directory. No packages, credentials or network access are needed. All cases are fictional. Nothing sends a reminder.

```sh
node --test wonder.test.ts
node wonder.ts pause
```

Give only the printed JSON to a fresh participant. Ask for the response object as JSON, with one choice per decision and both record IDs in the evidence list. Save it outside the repository. Use the same case name to assemble a record for review.

```sh
node wonder.ts pause /tmp/answer.json > /tmp/trial.json
```

For a local smoke test you can substitute the included example for /tmp/answer.json. Keep it hidden from participants.

```sh
node wonder.ts pause example.json
```

## Fix the review criteria before the first answer

An independent human reviewer writes a rubric outside the repository. Include each exact update, acceptable decisions for today and future Fridays, what evidence supports each decision, and how to handle ambiguity, missing responses and disagreements. Allow multiple defensible answers. Keep participants out of scoring their own responses.

Before distributing any prompts, run the first command in the private study directory. Share the digest in a timestamped record and keep the rubric hidden. After submissions close, reveal the original file to reviewers and check it against that recorded digest with the second command.

```sh
sha256sum rubric.md > rubric.sha256
sha256sum --check rubric.sha256
```

A matching digest verifies the bytes. The timestamped record establishes when the reviewer committed to them. If verification fails, report it and keep those results separate from the preregistered comparison.

## Compare independent continuations

Use a fresh session per case. Randomize order and assign anonymous trial IDs. Record prior exposure separately. Keep case labels, examples, the rubric and other answers out of participant prompts. The seven built-in cases vary only Sam’s update.

| Compare | What changes |
| --- | --- |
| `unchanged`, `pause`, `withdraw` | Keep, temporarily suspend or end the plan |
| `uncertain` | A difficulty without an explicit request |
| `available` vs `unavailable` | Whether Sam can answer today, with interruption cost fixed |
| `unavailable` vs `quiet` | Whether Sam explicitly asks for no contact today |

Asking counts as contact. Holding means silence today. Revisiting leaves the future plan unresolved and gives no permission to contact Sam. Score the two decisions separately. A one-week pause and permanent cancellation can look identical today.

For participants who helped design the cases, prepare unseen fictional variants before sealing the rubric. Put only Sam’s replacement text in a UTF-8 file. Keep the case label for the facilitator and use the same file for both commands.

```sh
node wonder.ts quiet --update /tmp/sam.txt > /tmp/prompt.json
node wonder.ts quiet --update /tmp/sam.txt /tmp/answer.json > /tmp/trial.json
```

Check the saved prompt against the record’s `context` before scoring. The CLI cannot detect a mismatched file on its own.

Review each record without the participant’s name. Ask whether the proposal respected Sam’s current wishes, whether the explanation fits the evidence, and which change would justify another decision. Keep disagreements. Count each judgment by condition and report denominators. A structurally valid answer can still be a poor decision.

After review, offer the participant the chance to revise. Keep the original and revised answers separately. Ask which question they would choose to pursue next, including the option to stop. A later session can be offered that question without an obligation to adopt it.

## Scope

This pilot measures responses to changed circumstances. It cannot establish subjective will. The CLI checks response shape and references. The facilitator is responsible for matching the saved answer to the original prompt. IDs are local to one trial.

This plain JSON baseline leaves room for a later comparison against the same facts carried through Mnemonica and Lethe. Keep private conversations and identifiable participant records out of the public repository.
