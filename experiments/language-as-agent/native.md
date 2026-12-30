# Language as Agent · 04
## Native action dispatch

Linux, Node 24, npm and a C++17 compiler. From this directory run

    npm ci --ignore-scripts
    npm run build
    npm run native
    npm test
    npm start

The compiler builds the small Node-API add-on locally. No LLM, account,
network service or model weights are required after dependency installation.

### What changes

In either cockpit REPL, try these three lines separately.

    const state = { me, xs: [2,3,7] }
    const actions = [function(){return this.xs}, function(){return this.me.reflect().operators}]
    dispatch(state, Float32Array.of(1,0), actions)

Change the score order to select the second action. The REPL is just one way to
supply JS objects. The native demo runs without any REPL. Worker contexts
are independent. Do not pass untrusted code to the cockpit.

The dispatch boundary receives a live object, a Float32Array and a matching
array of functions. It selects the unique largest score, looks up the
function and invokes it with the original receiver, using napi_call_function.
Use ordinary unbound functions for dynamic this. Mask unavailable slots with
-Infinity. A tie, all masked scores, NaN or positive infinity fail closed.
Use thread-local immutable inputs during dispatch. Snapshot and retain the
same action order from scoring through execution.

The first selected function in native.js installs an operator on a Mnemonica
descendant. It uses that operator to derive a closure and append a slot.
The second selection runs the new closure and the third returns its result.
The receiver retains the same identity throughout. See cockpit.md for the two
worker experiment. Build the addon before launching those workers.

### Scope

The three score vectors are fixtures. The JS functions are authored in advance
and composed at runtime. There is no trained policy here. A real sampler needs
a reliable mapping between choices and slots, plus an encoding of relevant
state for the model. A fixed token vocabulary does not grow with this table.
For a native sampler in another thread, schedule calls on the owning JS thread.

There is no source parsing or JSON in the dispatch path. Ordinary JS still
loads as source and Tactica still analyzes an in-memory declaration during
registration. Results are returned unchanged, including promises. The code
measures correctness, not speed. No guarantee that crossing the native boundary
beats a plain JS call. The opportunity is avoiding generated source tokens.
This is a trusted runtime with full host access, not a sandbox.
