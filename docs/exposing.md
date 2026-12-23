# Exposing sproutd

This page is for putting `sproutd serve` behind a hostname on a server. It lists what the default install does and
does not do, gives two reverse proxy recipes, and says how an app reaches a private address ([Reaching private services](#reaching-private-services)). Read [Security](../README.md#security) first: `sproutd serve` is not a
sandbox, it is not multi-tenant, and apps run as your user.

## What the default install does

- **Listens on loopback only.** `sproutd serve` binds `127.0.0.1` and `::1` on port 8787. `--listen [HOST:]PORT` changes
  that. Binding any other address prints `listening beyond this machine` with the reason to put a proxy in front.
- **No TLS.** The daemon speaks plain HTTP. HTTPS comes from the proxy in front of it.
- **No admin surface on the network.** The operator API (`sproutd status`, `list`, `logs`, `reload`) is a unix socket
  with mode 0600 in the state directory, which has mode 0700, and every call needs the bearer token in that directory.
  The modes keep other users of the machine away from it. An app can reach it, because apps run as your user (see
  [operations.md](operations.md), section 6).
- **One more port for each `dev.port`.** An app whose wrangler file sets `"dev": {"port": N}` is also served on port N, on
  the same addresses as the main port. With `--listen` on a public address that is another public door, and the firewall
  is yours. Ports below 1024 and ports held by another app or another program are refused with a warning (the app stays
  served by hostname), and a `dev.port` equal to the main listener's port opens no extra listener; see
  [operations.md](operations.md), section 6 ("An app's own port").
- **Routing is by host name.** The daemon picks the app from the `Host` header. A request to the bare address answers
  404.

## Name the public host in `routes`

An app is reached by the names in its wrangler `routes`. Without `routes` (or `route`), an app is `NAME.localhost` only, unless the file sets `workers_dev: false`. Setting
`routes` turns `NAME.localhost` off unless the file sets `workers_dev: true` (checked: `Host: NAME.localhost` answered 404 once the app had a `routes` entry), so list every name the app should answer to:

```jsonc
{
  "name": "visits",
  "main": "src/index.js",
  "compatibility_date": "2026-12-01",
  "routes": [{ "pattern": "visits.example.com", "custom_domain": true }]
}
```

Each app needs its own host name. A route is `HOST` or `HOST/PREFIX`; wildcard host names, ports, schemes and a `*` anywhere in the
path but at its end are refused (operations.md, section 6, "Routing").

## The proxy must keep the Host header

Because routing is by host name, a proxy that rewrites `Host` to `127.0.0.1:8787` sends every request to the 404.
Both recipes below keep the `Host` the client sent.

### Caddy

```
visits.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Caddy serves a site address that is a domain name over HTTPS by itself ([reverse proxy quick start](https://caddyserver.com/docs/quick-starts/reverse-proxy)). For a plain HTTP upstream, `reverse_proxy`
passes the incoming `Host` through unchanged ([reverse_proxy, "Defaults"](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)),
so there is nothing to add. Do not add `header_up Host ...`.

Checked on a boat VM with sproutd 2026.12.18 and Caddy 2.11.9, on a plain HTTP site address (`http://app.example.test:2080`) and an app with a `routes` entry for `app.example.test`: the request through Caddy reached the app with the `Host` the client sent (`app.example.test:2080`, the port is ignored for routing). The HTTPS and certificate step was not run.

### Cloudflare Tunnel

With a locally managed tunnel, `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /home/USER/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: visits.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

Leave `originRequest.httpHostHeader` unset: it is the setting that replaces the `Host` header on requests to the local
service, and its default is empty ([origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)).
In a dashboard-managed tunnel, leave the "HTTP Host Header" field of the public hostname empty. The ingress file format
is in [configuration file](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/),
and creating the tunnel in [create a locally managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/).

Not run: the Cloudflare Tunnel snippet needs a Cloudflare account and tunnel credentials. It follows the pages above and
was not tested against sproutd.

With a tunnel, sproutd can stay on loopback and the machine needs no open inbound port.

### Cloudflare Access in front

To ask people to sign in before a request reaches the app, add a self-hosted Access application for the same public
host name, with an Allow policy ([self-hosted applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/);
its page says applications are deny by default until a policy allows). Access decides who reaches the host name. sproutd
does not see the login. Access only covers requests that arrive through Cloudflare, so use it with the tunnel and keep the
listener on loopback: a request that reaches sproutd another way, for example straight to sproutd on a public
address, or to a second port from `dev.port`, does not pass through Access. A Caddy site on a public address is such a path.

## Reaching private services

On a self-hosted box, an app reaches a database or an internal API by its private address with `fetch()` or with
`connect()` from `cloudflare:sockets` (compatibility date 2026-11-17 or later). There is no VPC or tunnel layer between
the app and the address. These are the facts checked on a boat VM with sproutd 2026.12.18 (the egress and wrangler-field source did not
change between that tag and main at 351a132), with one listener bound on the VM and one on a second private address.
The refusal hint, the host's log line for a refused connection and the start line for the VPC fields below are those of the
sproutd that follows 2026.12.18: they come from its source and its tests, not from that VM run.

- **The default refuses private addresses.** `fetch()` to a loopback, private or reserved address fails with
  `fetch() refused: 10.99.0.2 resolves to 10.99.0.2, a private or reserved address (10.0.0.0/8). An operator can allow it
  with the config line 'egress-allow 10.99.0.2' (under sproutd serve, in a file in STATE/serve.conf.d/, then restart)`.
  Earlier versions ended the text with `SB_EGRESS_ALLOW=10.99.0.2`, a variable that changes nothing when set in the
  environment of `sproutd serve` (see `egress-allow` below). Checked: `127.0.0.1`, `localhost`, `[::1]`, `10.x`, `172.17.x` and `192.168.x`
  addresses. The same default refuses port 25, and refuses this machine's own public address except on ports 80 and 443.
- **`connect()` is refused by the same default, with a shorter message.** `connect()` to `127.0.0.1:5432` and to a
  private address fails with `Error: proxy request failed, cannot connect to the specified address`. The message does
  not name the egress rule, and nothing is written to the app's log. The host writes one line to its own standard error
  for a refused outbound connection, from `connect()` or `fetch()`: `egress: app NAME: outbound connection to HOST:PORT
  refused by the private-address rule: ...`, with the reason the app was told and what an operator can change. The rule
  is `private-address`, `port-25`, `own-address`, `own-address-unknown`, `rate`, `setup` or `pool`. The `port-25` and
  `own-address` lines name the `egress-allow ADDRESS` config line (`own-address` also `egress-deny`), and the `rate`,
  `setup` and `pool` lines say there is no config word for them. A repeat for the same app and rule is held back for a
  while, and the next line ends with `(N more refused since the last line)`. The app's own request log line is not changed.
- **Allow an address with `egress-allow`.** `egress-allow ADDRESS[,ADDRESS]` (or `*`) is a line of the daemon's config.
  `sproutd serve` writes its own config to `STATE/serve.conf` at every start, so put the line in a drop-in file beside it,
  `STATE/serve.conf.d/egress.conf` (mode 0600 here), and restart `sproutd
  serve`. Checked this way: `fetch()` and `connect()` reached listed addresses. Setting `SB_EGRESS_ALLOW` in the
  environment of `sproutd serve`, as the refusal text of earlier versions said, did not change anything: `fetch()` was
  still refused.
- **A listed address skips the other egress rules too.** Checked: this machine's own public IPv6 address on port 9102
  answered once it was listed, and port 25 on a listed address was no longer refused (the connection failed only because
  nothing listened there).
- **`egress-deny ADDRESS-OR-CIDR`** names more addresses that count as this machine's own. Checked: on its own it changed
  nothing for the addresses tried (private ones were refused already), and an address on both lists was reachable.
- **Postgres works over `connect()`.** With `egress-allow 127.0.0.1`, an app with `"compatibility_flags": ["nodejs_compat"]` and
  compatibility date 2026-12-01 connected to PostgreSQL 16.16 on the same VM (`127.0.0.1:5432`, `scram-sha-256` password
  login), ran a query with a parameter and an insert, and closed, with `pg` 8.23.1 and with `postgres` (postgres.js) 3.4.11.
  Not checked: TLS to the database, a database on another machine, a connection pool, long-lived connections.
- **`vpc_services` and `vpc_networks` bindings are not implemented.** `sproutd build` refuses a wrangler file that declares
  either (``vpc_services: sproutd has no engine for `vpc_services` ...``, exit 1). `sproutd serve` accepts an app that is
  compiled already and names one, and says at every start, without `--verbose`, once for each field, that the field is
  declared and the daemon has no engine for it (``APP: `vpc_services` is declared, and this daemon has no engine for it:
  the binding is undefined in the app``). The binding is undefined in the app: `env.VPC` has type `undefined`,
  `Object.keys(env)` is empty, and `env.VPC.fetch(...)` throws `TypeError: Cannot get property of null`. An uncaught one
  is a 500 `Internal Server Error` with `Uncaught (in fetch) TypeError: Cannot get property of null` in the app's log.
  Neither of those texts names the field, which is why the start line does.
  Cloudflare's `hyperdrive` field behaves the same way, except that its start line comes only with `--verbose`.

## Limits

- Apps run as your user with limits only: [README](../README.md#security) and [SECURITY.md](../SECURITY.md).
- sproutd itself has no TLS and no login.
- Not measured here: how much traffic a proxy in front of sproutd adds.
