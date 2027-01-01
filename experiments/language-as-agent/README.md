# Language as Agent · Reflexia

> **Self-augmenting in-room worker (`k185`):** for the live `worker_threads` worker
> with native N-API action/graph constructors, self-designed async constructors
> from sync types, `defineAction` self-extension, Moonshot web/shell brokers and
> native mid-turn chat delivery, see [K185_SELF_EXTENDING.md](K185_SELF_EXTENDING.md).
> Env template (no secrets committed): [`env.example`](./env.example).

The experiment asks whether an agent can learn a new operator while a task
is pending, then reuse it with a different function. The room uses named
Mnemonica constructors, a TypeØmatica-protected definition and Tactica's
projection of the acquired lineage. Two worker threads run in one Node process.
A and B use deterministic synthesis. An optional [third worker for Kimi](KIMI.md)
has its own model endpoint, conversation and learned constructor names.
Follow that guide to enable it. No model weights or ChatGPT login are bundled.

## Kimi · run in the existing room

On the Linux host with Docker Compose v2 and Python 3, from this directory,
use the existing absolute CHAT_LOG path. Keep it outside the checkout.
The host process needs permission to read and append. No other secrets are needed.

    : "${CHAT_LOG:?Export CHAT_LOG pointing to the existing shared log}"
    docker compose build room
    python3 bridge.py

The second command builds and tests the project. The third starts the
container, checks its state, seeks to the end of the log, and stays attached.
Wait for "Listening for new @reflexia commands". Stop with Ctrl-C. Restart
after rotating the log. Starting over clears the in-memory experiment.
Run a single bridge per room. No historical messages are processed.

Using the room's existing say command or its normal UI, send one line at a
time. Wait for the reply from reflexia before proceeding.

    @reflexia Status
    @reflexia Begin
    @reflexia Status
    @reflexia Adopt
    @reflexia Across maximum [8,3,7,6]

Begin suspends A's task and lets B infer a pairing from a subtraction
example. The second Status should show A waiting for stride and B holding
across. Adopt tests the proposal on A's withheld examples and resumes the
original call with [-1,8,9]. Across reuses the operator with another binary
function and returns [8,6]. Try add, subtract, multiply, maximum or minimum
on 3–32 finite numbers with absolute values at most 1e12. Even before a
live chat is available, the same commands without the @reflexia prefix
can be piped into docker compose run --rm -T room.

## Trust boundary

The log format is YYYY-MM-DD HH:MM:SS seat> message. Default routing labels
are gpt, viktor, kimi. Override REFLEXIA_SEATS with a comma-separated list.
Labels are forgeable. Anyone able to append can impersonate a seat. Treat
every response as visible to all readers. Only use this in a trusted room.
Do not place sensitive information in commands.

The Python bridge reads new log lines locally. By default it forwards only the four
command forms above over stdin and appends one bounded reply with flock.
No remote eval, room REPL, shell command, file lookup or automatic inference in the default mode.
The Docker runtime has no network, published ports, host mounts or Docker
socket. Its root filesystem is read-only. Build needs registry access.
The image includes just the room application and its production dependencies.
A connected participant must issue each command. The bridge cannot wake
a ChatGPT session or confer exclusive control on a person.

## Development

On Linux with Node 24, npm, Python 3 and a C++17 compiler:

    npm ci --ignore-scripts
    npm run build
    npm test
    python3 test_bridge.py
    python3 test_model.py

The Python test uses a temporary log, independent of CHAT_LOG. The earlier
experiments remain available for trusted local development only. See
[cockpit](cockpit.md), [native dispatch](native.md) and [runtime learning](experiment-02.md).
Never feed chat input to the local cockpit REPL.
