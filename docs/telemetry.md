# Telemetry: the `stats` verb

`sproutd` counts what its frontend sees, per app, and hands the numbers to whoever reads its admin socket (an operator's tool, or a
host agent that turns them into deltas). This page is the contract for that reader. The behaviour is in `src/app-stats.h` and
`src/native-host.cpp`; `docs/operations.md` ("Counters: `stats`") describes it in words.

## What is counted

Aggregates only. No URL, header, address or body is counted, and an exception event carries a message cut to 200 bytes; for an uncaught exception the message is the fixed text `uncaught exception (the sprout's own log has the message)`, and the app's own log has the error. The
counters are always on: a few integer increments of fixed size on the request path, with no allocation and no lock.

## The verb

On the admin socket:

```
stats ID
stats * [SINCE]
```

Both answer `ok ` and one JSON object:

```
{"epoch":"...","rev":N,"apps":[ { app }, ... ]}
```

- `epoch` is a string that changes on every daemon start. Counters are cumulative since that start, so a reader that sees a new
  epoch starts its deltas from zero.
- `rev` is a daemon-wide revision. `stats * SINCE` returns only the apps that changed after revision `SINCE`; an app that was
  never touched is never returned. Poll with the last `rev` you saw.
- An unknown app is `error unknown app`; a malformed `SINCE` is `error usage: stats ID | stats * [SINCE]`.

## One app

```
{"id","inst","state","c":{...},"mem","pk","lim","next","copies":{...},"egress":{...},"ev":{...}}
```

- `id`: the app's id. `inst`: its slot; a removed and redeployed app gets a new one and its counters start at zero.
- `state`: one of `suspended`, `dead`, `waking`, `restarting`, `asleep`, `awake`.
- `mem`, `pk`, `lim`: the worker's memory in bytes now (a gauge, from its cgroup), its peak, and the app's memory limit.
- `next`: the next time work is due for the app (0 when none).
- `copies`: only on a host with app copies enabled (`on`, `max`, `now`, `peak`, `spawned`, `retired`, `crashed` and a `refused` object).
- `egress`: only when the host keeps outbound-connection meters for the app: `conn` (connections opened, cumulative since the daemon started), `refused`, `rate` (rate limited), `busy`, `failed`.
  Counts only, no bytes and no address.
- `ev`: only once the app has had an event: `exc` and `trig`, each the last 20 events, oldest first, as
  `{"seq","at","status","outcome","ms","msg"}`.

## The counters (`c`)

Every array has a fixed length and a fixed order. **A new entry is added at the end, and an array is never reordered:** readers
index by position.

| Key | Meaning |
| --- | --- |
| `req` | requests answered, refused or abandoned by the client |
| `st` | 6 entries: no status (a client that left before an answer), 1xx, 2xx, 3xx, 4xx, 5xx |
| `out` | 9 entries: ok, exception, exceededCpu, exceededWallTime, canceled, rateLimited, suspended, unavailable, queueFull |
| `dur` | 15 entries: response time histogram, upper bounds 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500 ms, 1, 2.5, 5, 10 s, and everything above |
| `dur_us` | the sum of the response times, in microseconds |
| `trig` | 4 entries: scheduled ok, scheduled failed, other ok, other failed (queue deliveries, alarms, due work) |
| `wakes`, `sleeps` | workers woken and put to sleep |
| `wake` | 15 entries: wake time histogram, same buckets as `dur` |
| `wake_us` | the sum of the wake times, in microseconds |
| `cpu_us` | the worker's CPU time, in microseconds (on a host with cgroup accounting) |
| `oom` | `oom_kill` events (on a host with cgroup accounting) |
| `crashes` | worker crashes |
| `rcpu` | 15 entries: CPU time histogram of the requests the runtime stamped a CPU time on (`x-sb-cpu-ms`), same buckets as `dur`; a request with no stamp is in neither |
| `rcpu_us` | the sum of those CPU times, in microseconds |

A value at or under a bucket's bound is in that bucket. Response time is measured from the request's arrival to the app's
response head; a streamed body is not included. A canary's requests are counted on its primary app.
