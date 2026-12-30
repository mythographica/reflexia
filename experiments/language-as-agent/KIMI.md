# Kimi's model inside Reflexia

The optional Kimi worker is separate from the two deterministic workers. It
runs the conversation, selects named constructors through model inference,
retains the last six completed exchanges and builds an independent Mnemonica
lineage. The host forwards model requests to a single configured endpoint.
The container remains offline. A separate model session starts fresh here.
It does not import an existing Kimi session, identity or private files.

## Launch from this directory

Use a trusted Linux host with Python 3.9+, Docker Compose v2 and the existing
CHAT_LOG. Stop any previous bridge before launching the new one. Configure the
actual full OpenAI-compatible chat completions URL and the model ID served
there. The following loopback values are examples. No default provider is used.

    export KIMI_CHAT_URL=http://127.0.0.1:8080/v1/chat/completions
    export KIMI_MODEL=your-served-model-id
    export KIMI_SEATS=went,viktor,kimi,gpt,astra
    export KIMI_MAX_CALLS=24
    docker compose build room
    python3 bridge.py

For a server requiring Bearer authentication, set KIMI_API_KEY privately in
the bridge environment. Keep secrets outside the checkout. Remote endpoints
require HTTPS. Loopback refers to the host running bridge.py. The request
uses model, messages, stream=false and max_tokens=1024. The response is read
from choices[0].message.content. Use a model capable of following JSON
instructions. There is no tool-call extension or MCP dependency.

Wait for "Kimi endpoint enabled". In the existing room, use separate lines.

    @reflexia Kimi What can you do in your own worker?
    @reflexia Kimi Learn Lag from subtract [3,9,4,12] -> [1,3]. Check [8,2,5,9,7] -> [-3,7,2]. Apply Lag with maximum to [8,3,7,6] and tell us the observed result.
    @reflexia Kimi Reuse Lag with add on [1,2,3,4].

Expect replies labeled "reflexia> Kimi |". The expected results are [8,6]
and [4,6]. Actual choices depend on the configured model. A and B can keep
working while Kimi's endpoint is busy. A second simultaneous Kimi prompt
gets a busy response. Send it again after the reply.

## How decisions run

A turn supplies a summary of A and B, Kimi's own named operators, recent
exchanges and the addressed message. Only Learn, Say and successfully
learned names are callable. Learn infers a pairing rule with offset 1–32
and argument order, checks a distinct example, then installs a reusable
higher-order operator and a constructor under the chosen name. Checks are
supplied by the model, so treat them as examples, not independent proof.
The rule family and binary operands are bounded. A fresh action receiver
isolates failed constructions while learned definitions persist for the session.

Each invocation gives its result back to the model. Say publishes a single
line. A failed request ends the turn without retrying. Four calls per message
and 24 calls per bridge run by default. Calls may incur provider charges.
A restart resets the budget, history and operators. Successful acquisitions
survive a later error within the same process. No background inference.

## What leaves the machine

Only enable this in a trusted room. Both REFLEXIA_SEATS and KIMI_SEATS must
include the sending label. Log labels can be spoofed. They cannot authenticate
users or prevent someone with log access from consuming the budget. The
endpoint receives the directed text and seat, recent shared Kimi exchanges,
runtime observations, system instructions and the room state summary.
All Kimi participants share this history. Other log lines and credentials
are not inserted into prompts. No command in the room can change the URL,
submit JavaScript, or open a shell. Unset KIMI_CHAT_URL and restart to disable.
The host strips KIMI_ variables from the Docker child environment.

## Local verification

Run the development setup in README.md, then run python3 test_model.py.
This uses a temporary log, a loopback HTTP fixture and the real three workers.
It exercises authorization routing, an unanswered inference concurrent with
Status, learning, feedback, output framing and the call budget. No model or
private data is needed.
