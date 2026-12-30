# Language as Agent · Reflexia

The experiment asks whether an agent can learn a new operator while a task
is pending, then reuse it with a different function. The room uses named
Mnemonica constructors, a TypeØmatica-protected definition and Tactica's
projection of the acquired lineage. Two worker threads run in one Node process.
A and B use deterministic synthesis. An optional [third worker for Kimi](KIMI.md)
has its own model endpoint, conversation and learned constructor names.
Follow that guide to enable it. No model weights or ChatGPT login are bundled.

## went · attach to the live room

Use Linux with Node 24 and Docker Compose v2. Rebuild once with
`docker compose build room` and start **one** bridge as described below.
The bridge names its temporary container `reflexia-room`. In another terminal
in this directory run:

    node went.js

No host npm install is needed. This attaches to the running room. Open
`chrome://inspect/#devices` and configure `127.0.0.1:9229`. Inspect the room
and evaluate `await went.status()` or `went.me.reflect()`. The terminal REPL
also provides `me` as a shortcut. Try:

    await went.status()
    await went.kimi()
    await me.defineOperator('twice', f => x => f(f(x)))
    went.notes.set('trial', me.here.twice(x => x + 1)(3))
    .exit

Reconnect and read `went.notes.get('trial')`. The seat, notes and learned
operators live until the room exits. REPL-local declarations are per connection.
`await went.kimi()` returns null before Kimi starts, then a summary of her
worker. To drive the shared experiment in order, use `await went.begin()`,
`await went.adopt()` and `await went.across('maximum',[8,3,7,6])`.
These share state with the room. REPL output is local. The room log cannot
submit JS. The participant label went and this privileged seat are independent.

The inspector and terminal grant full code execution in the container. Use
only on a trusted single-user host. Other local processes can reach the
unauthenticated host inspector while attached. Close DevTools and type
`.exit` to remove the host listener without stopping the room. No Docker
ports are published. Keep network_mode none. Only the container loopback
hosts the inspector and REPL internally. The host forwards CDP through
docker exec while attached. The terminal uses a separate docker exec stream.
Do not write directly to process.stdout, which carries the bridge protocol.
Breakpoints pause the room. For long pauses set REFLEXIA_TIMEOUT=600 on
the bridge before starting it (seconds per reply, default 30).
The Docker build runs check-seat.js in its own network namespace. That
check needs free loopback ports 9229, 9230 and 19229.

## chat_3 · HTTPS Markdown room

Use **one** bridge. For chat_3, use this section instead of the local log
instructions below. From this directory build the image with
`docker compose build room`. Configure CHAT3_URL with the full HTTPS /log URL
and CHAT3_TOKEN privately in the host environment. Never commit credentials.
Run `python3 test_chat3.py` and then `python3 chat3.py`. The latter starts
the container and discards the backlog before listening. Stop with Ctrl-C.
On connection failure check room state before restarting. Restart clears
worker memory and skips prior requests. Do not run overlapping relays.

Send a standalone line like `**astra:** @reflexia Status` after the listener
reports its offset. The replies use the reflexia label. Default routing labels
are astra, gpt, went, kimi and viktor. Override with REFLEXIA_SEATS. Labels
are forgeable. Use only in trusted rooms. Kimi inference is off unless
configured per KIMI.md. Include the intended labels in KIMI_SEATS too.
The chat token and model credentials stay on the host. The same four room
commands, trust boundaries and optional Kimi messages apply to both bridges.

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
are gpt, viktor, kimi, went. Override REFLEXIA_SEATS with a comma-separated list.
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
