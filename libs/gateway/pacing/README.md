# gateway-pacing

Keeps a DataGateway inside its upstream's rate limits (#1006). The DataGateway
asks a **budget** before each upstream call. The budget lets the call go, has a
live call wait a moment for room, or says how long until there is room.

It is plain TypeScript with no dependency on the server, an HTTP client or
Redis. A DataGateway doesn't need it: one written in another language, or that
paces itself some other way, only has to give the contract's throttled answer
and honour the traffic class.

## Using it

Describe the upstream's limits once, and keep the budget for as long as the
DataGateway runs:

```ts
import { createUpstreamBudget } from '@boardgamesempire/gateway-pacing';

const budget = createUpstreamBudget({
  layers: [
    {
      name: 'store',
      per: 'upstream',
      routes: ['search', 'details'],
      windows: [{ max: 200, periodMs: 300_000, marginMs: 1000, liveReserve: 40 }],
      inFlight: { max: 8, liveReserve: 2 },
    },
    {
      name: 'profile',
      per: 'account',
      routes: ['owned-games'],
      windows: [
        { max: 10, periodMs: 15_000, marginMs: 500, liveReserve: 2 },
        { max: 30, periodMs: 300_000, marginMs: 1000, liveReserve: 5 },
      ],
    },
  ],
  maxLiveWaitMs: 5000,
});
```

- A **layer** is one limit the upstream enforces. `per: 'account'` counts each
  upstream account on its own. A call goes out only when every layer its route
  draws on has room.
- A **window** allows `max` calls in any period of `periodMs`, plus its
  `marginMs`. A layer can have several, such as one for bursts and one for the
  long run.
- The **reserve**, `liveReserve`, is the part only live calls may use, so an
  import never uses up the room a search needs.

Then ask it before each upstream call:

```ts
async function search(query: string, signal: AbortSignal) {
  const request = { route: 'search', signal, trafficClass: 'live' } as const;
  const admission = await budget.admit(request);

  if (!admission.admitted) {
    return throttled(admission.retryAfterMs);
  }

  try {
    signal.throwIfAborted();
    const response = await fetch(searchUrl(query), { signal });

    if (response.status === 429) {
      budget.observe(request, { kind: 'throttled', retryAfterMs: retryAfterMs(response) });
    }

    return await answer(response);
  } finally {
    admission.release();
  }
}
```

- **Call `release` in a `finally`.** It gives back the call's place among those
  open at once, however the call ended.
- **Check the signal once admitted.** A call can be cancelled between being
  admitted and being sent.
- **Call `observe` after a 429, before `release`.** The budget then holds the
  other calls back too, and none slips out through the place this one frees.

A background call is always answered at once. A live call waits behind the live
calls that came before it, for `maxLiveWaitMs` at most, or until its `deadline`
if that is sooner. A call that can't go in that time is refused straight away.

If you send a live call again, after a 401 or a 429, give the time its first
attempt spent in `admit` as `waitedMs`. The two then share one longest wait.

## Choosing the numbers

- **Set `periodMs` to what the upstream states, and give each window a
  margin.** The network can bring calls together, so the spacing they arrive
  with isn't the spacing they left with. For 4 calls a second, use a `periodMs`
  of 1,000 and a `marginMs` of 100. Don't add the margin to `periodMs`: a limit
  the upstream names is matched to a window by its period.
- **Keep the reserve small but never 0 when background calls share the layer.**
  At 0, an import can use the whole window.
- **A route's `cost`** is how many upstream calls it makes, for one that knows
  before it starts. They are admitted together or not at all. A cost above what
  a window could ever hold throws.

## What it learns

`observe` passes on what the upstream says about its limits. That only ever
tightens the budget; the configuration is the ceiling.

| Signal      | When                                                      | What it does                                                                                                                                           |
| ----------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `throttled` | The upstream refused a call, as with a 429.               | Stops calls for `retryAfterMs`, or for the layer's shortest window without one.                                                                        |
| `remaining` | The upstream said how many calls are left.                | Counts as many as it takes to match, until `resetAfterMs`, or for a whole window without one. A call already counted is held until `resetAfterMs` too. |
| `limit`     | The upstream named a limit, such as in the body of a 429. | Lowers the window of that period, or adds one that counts the calls the layer's longest window does. Send the 429 itself as `throttled` too.           |

- **Name the layer when the route draws on several.** A `limit` or `remaining`
  that doesn't throws, because one account's number on a layer that every
  account shares would hold them all back. A `throttled` with no layer stops
  each one the route draws on, which is short and safe.
- **An account is forgotten once its windows are empty,** and with it any limit
  it taught. The next 429 teaches that again, and a limit the upstream has
  raised is noticed.
- **Numbers the upstream sends never throw.** One that makes no sense is
  ignored, or read as not given.

The counts live in the process and go when it does. Two copies of one
DataGateway would each keep their own, so run one.

## Running unit tests

Run `npm run nx -- test gateway-pacing`.
