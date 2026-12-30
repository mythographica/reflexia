# Language as Agent · Experiment 02

Tested on Node 24. From this folder run

    npm ci --ignore-scripts
    npm run replay
    npm test
    npm run live

The first demo replays a live intervention. The last command opens a trusted
local Node REPL with one task already suspended. No API key, model or MCP
server is included. JavaScript entered here has your full Node permissions.
Use only your own trusted, pure, synchronous functions. The runtime can invoke
a proposal many times during search. It cannot undo side effects.

## Take my place

Enter these lines in the live REPL. The first proposed primitive deliberately
fails. Inspect the remaining need before making the second proposal.

```js
me.reflect('rss=1').vocabulary
me.reflect().needs
await me.offer('typicalStep','middle','series','number',a=>[...a].sort((a,b)=>a-b)[Math.floor(a.length/2)]).catch(e=>e.message)
me.reflect().needs
await me.offer('typicalStep','median','series','number',a=>{const b=[...a].sort((x,y)=>x-y), n=b.length;return (b[Math.floor((n-1)/2)]+b[Math.floor(n/2)])/2})
await done
me.here.typicalStep(log(11,10,9,200))
me.reflect().graph
```

Expect 5.5 from the pending call and -1 on the fresh log. Exit with .exit.
Use me.cancel('typicalStep') to reject an unresolved call. Awaiting done
before offering a solution can block the REPL.

## Inside the task

session.js shows two activities on one root. The second listens for a need,
then supplies a new primitive. Only the primitive comes from the participant.
The runtime searches for the complete solution. The replay uses hand-written
proposals captured from the experiment. No autonomous model is running.

* this.reflect(sample) returns a snapshot of words, events, pending contracts
  and the Tactica lineage. this.here resolves to the current descendant.
* this.nextNeed() subscribes once to the next unresolved search. Subscribe
  before starting the task. Use reflect().needs for already outstanding work.
* createAgent({live:true}) suspends only exhausted searches with no match.
  No timeout. Keep the host alive via a REPL or another event source.
  Concurrent calls share the original contract. Cancel to retry a new one.
* this.offer(taskName,word,inputKind,outputKind,fn) tests a fresh primitive
  against that task. Checks apply to the composition. They do not prove the
  primitive correct in isolation. Use stable, deterministic functions.
* No model weights, conversation or remote connection are bundled.
  The live participant uses the REPL. The repeatable example uses a JS listener.
  Neither automatically reads user files or sends data anywhere.

## Original experiment

A small experiment in acquiring executable vocabulary while a task is running.
Tested with Node 24. Unzip, enter the project directory and run

    npm ci --ignore-scripts
    npm run original
    npm test

The demo needs no model, token, MCP service, build step or network after installation.

## Try changing the language

Run this in a Node REPL in the project directory.

```js
const { createAgent } = require('./')
const a = createAgent()
const before = a.self
await before.act(async function () {
  return this.tools.anyName('queue=5\nqueue=13\nqueue=7', {
    examples: [['queue=0\nqueue=2', 2]],
    checks: [['queue=8\nqueue=12\nqueue=6', -2]]
  })
})
// 2
a.describe()
a.self.anyName('queue=54\nqueue=4') // -50
before.anyName // undefined
```

The example name carries no implementation or special meaning. Replace the
check with a desired answer of 4 and start a fresh agent. Inspect which
operation it chooses and why the same data now produces a different answer.
Use additional cases to distinguish plausible but wrong implementations.

## What lives where

* The Mnemonica root runs a supplied activity with its own receiver. Its
  inherited tools proxy follows the live head. An already-running function
  keeps its original this. Each acquired method is an own property on a new
  async successor, accessible directly and inherited by future successors.
* synthesis.js derives column selectors from example keys, then searches
  typed compositions breadth first. The vocabulary includes previously
  acquired functions. A separate set of checks eliminates false matches
  during search. These are selection cases, not a proof of generalization.
* For a chain of three or more steps starting with a primitive, the agent
  promotes the prefix to its own callable skill. The demo acquires
  skill1 = differences(column(rss)), growth = sum(skill1), then
  peakStep = max(skill1). No named solution is in the search engine.
* TypeØmatica FieldConstructor guards each stored definition against replacement.
  The operation wrapper checks actual inputs and results at every step.
* Tactica analyzes a generated, in-memory declaration of the proposed lineage
  before each registration. It checks paths and field names, not implementation
  semantics. The projection is never evaluated. No source files are rewritten.
* Unknown calls queue behind pending acquisitions. First successful definition
  wins for that name. Later calls use it and ignore further examples.
  Reserve skill followed by digits for generated names. Use lower camel case.

## Boundaries

Trusted local experiment. The caller supplies the task and examples.
The agent chooses compositions and intermediate tools. It cannot infer
arbitrary intent from a name, write arbitrary JS, or grant itself host access.
Accepted values are text, finite numbers and nonempty finite numeric arrays.
Log input is whitespace-separated key=value data, one observation per line.
Search is synchronous, limited to four operations and 4096 attempts per task.
Inputs and history are not size-limited. Use small examples.
Definitions last for this process. No sandbox, durable storage or transactional
rollback across multiple registrations. A rejected search or malformed input
does not publish a method. An unexpected host failure after a prefix was
published could leave the prefix installed.
