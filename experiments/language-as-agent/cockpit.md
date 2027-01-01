# Language as Agent · 03
## Two workers, one cockpit

Requires Node.js 24 and npm. From this directory run

    npm ci --ignore-scripts
    npm run demo
    npm test
    npm start

The first command downloads pinned dependencies. Everything else runs locally.
No API keys, MCP server, model weights, or network service. The agents are
deterministic JavaScript programs with bounded search. Both REPLs are real
Node shells with full local privileges. Use trusted code only. Workers provide
separate JS heaps and event loops, not security isolation. State is in memory.

### First flight

At the A prompt type each line separately and wait for the output.

    .start
    .status
    .adopt
    me.here.across(Math.max)([8,3,7,6])
    me.here.across((a,b)=>a/b)([2,5,8,15])
    me.reflect().graph

Wait for the offer before .adopt. The original task resumes with [-1,8,9].
The next two calls return [8,6] and [4,3]. .start and .adopt target A.
The scripted task runs once per session. Use .quit to exit.

A has an unsolved series transformation. It shares one example and the
hypothesis that subtraction is involved. B searches 64 pairing rules, varying
offset and order. The selected rule takes each element starting at position
two (zero based) and pairs it with the element two places earlier.
B installs an operator on a new Mnemonica descendant and transmits its two
parameters. The receiver reconstructs it with its own local implementation.
No remote function or closure is serialized. A has two additional checks.
A rejected rule leaves the need pending. The .adopt command authorizes A
to try the proposal. The automatic demo selects it for you.

### Talk to the human

Enter the first line and wait for the question. Switch workers while A waits.

    const answer = await ask('Which operand should I use?')
    .b
    say('I suggest maximum')
    .a
    .reply maximum
    me.here.across(operands[answer])([8,3,7,6])

The example assumes the first flight is complete. The answer is a string.
.reply goes directly to the selected worker even while await holds its REPL.
One open question per worker. .status works outside the REPL evaluation queue.
say broadcasts a visible note. Notes do not trigger inference.

### Construct a different operator inside either worker

    await me.defineOperator('twice', f => x => f(f(x)))
    await me.defineOperator('compose', (f,g) => x => f(g(x)))
    me.here.compose(me.here.twice(Math.sqrt), Math.abs)(-81)
    look()

The result is 3. Switch workers and inspect look() to verify locality.
me is the original receiver. me.here follows the newest descendant.
Operators take function operands and must return functions. They do not change
JS syntax. Use me.here for these synchronous higher-order calls. The original
me.tools interface handles asynchronous first-order synthesis.
For an independent pairing experiment try

    infer([['subtract',[8,2,4],[6,-2]]])
    infer([['add',[8,2,4],[10,6]]])

The second example leaves direction undetermined. Only the pairing rule
format is portable. Arbitrary local JS operators remain local.

### Source map

* cockpit.js routes terminal input and worker messages.
* worker.js hosts a Node REPL and the human question channel.
* pilot.js runs the exchange and holds back the receiver's tests.
* operators.js searches the pairing family and derives new functions.
* index.js maintains Mnemonica descendants, TypeØmatica definitions and
  Tactica's in-memory projection. Tactica checks the projected names and
  ancestry. The operator wrapper checks function shape. Neither proves
  semantics or verifies arbitrary JavaScript types.
* synthesis.js and experiment-02.md cover the earlier first-order engine.
* cockpit.test.js and agent.test.js exercise all three experiments.
