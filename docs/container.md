# Run with Docker or Podman

sproutd runs in a container without the installer. Each release publishes two images for `linux/amd64` and `linux/arm64` on
`ghcr.io/sproutboat/sproutd`. Both run as a non-root user and work on a read-only root file system.

| Image | Holds | Use it to |
| --- | --- | --- |
| `ghcr.io/sproutboat/sproutd:slim` | the daemon (about 35 MB unpacked, 12 MB to pull) | serve apps that are compiled already |
| `ghcr.io/sproutboat/sproutd` (`:latest`) | the daemon, the compile kit and the Bun it runs on (about 255 MB unpacked, 97 MB to pull) | compile a project, and serve it |

Tags: `:VERSION` and `:VERSION-slim` (for example `:2026.12.15` and `:2026.12.15-slim`) never change. `:latest` and `:slim` follow the
newest release. A release candidate has only its version tags (`:2026.12.15-rc.1`), never `:latest` or `:slim`.

## Compile an app and serve it

This is a Worker that counts visits in KV. Make a folder `hello` with a `wrangler.jsonc` and `src/index.js`:

```
mkdir -p hello/src
cat > hello/wrangler.jsonc <<'EOF'
{
  "name": "hello",
  "main": "src/index.js",
  "compatibility_date": "2026-11-18",
  "kv_namespaces": [{ "binding": "KV", "id": "kv_hello" }],
}
EOF
cat > hello/src/index.js <<'EOF'
export default {
  async fetch(request, env) {
    const visits = Number((await env.KV.get("visits")) ?? "0") + 1;
    await env.KV.put("visits", String(visits));
    return new Response(`Visit ${visits}.`);
  },
};
EOF
```

Compile it with the full image into a volume named `apps`, then serve that volume with the slim image:

```
docker run --rm --memory 4g -v "$PWD/hello:/src:ro" -v apps:/apps -v sproutd-cache:/cache \
  ghcr.io/sproutboat/sproutd build /src --out /apps/hello

docker run -d --name sproutd -p 8787:8787 -v apps:/apps:ro -v sproutd-data:/data \
  ghcr.io/sproutboat/sproutd:slim

curl -H 'Host: hello.localhost:8787' http://127.0.0.1:8787/
```

`build /src --out /apps/hello` writes `module.so`, `wrangler.jsonc` and `build.json` into `/apps/hello`, which is what `sproutd serve`
reads. The first compile downloads Zig (about 55 MB) into the cache volume, so give it network access; later compiles do not.

To serve a project from the full image directly, with no separate build step, mount the folder that holds it (or a folder of
projects) at `/apps` and let the default command compile it when the container starts:

```
docker run -d --name sproutd -p 8787:8787 -v "$PWD/projects:/apps" -v sproutd-data:/data -v sproutd-cache:/cache \
  ghcr.io/sproutboat/sproutd
```

The build of each project is written into the project's own `.sproutboat/` folder, so that mount must be writable by the container
user (see "Permissions").

Podman takes the same commands (`podman run ...`). Add `:Z` to a bind mount on a machine with SELinux, and `:U` to make a bind
mount belong to the container user in a rootless setup.

## Folders and ports

| In the container | Holds | Notes |
| --- | --- | --- |
| `/apps` | the folder of apps to serve: `NAME/module.so`, `NAME/wrangler.jsonc` and `NAME/build.json` for each app (with `:latest`, projects too) | read-only is fine for `:slim` |
| `/data` | state: KV, D1, R2, Durable Objects and queues, the admin socket and token | where the daemon keeps its state; the `:slim` image also writes to `/tmp` (the read-only example below mounts a tmpfs there) |
| `/cache` (`:latest`) | compiled builds, the compile kit's cache, Zig | keep it in a volume |

The default command is `serve --listen 0.0.0.0:8787 --data-dir /data /apps`. The daemon's own default address is `127.0.0.1`, which a
container's published port cannot reach, so the image listens on every interface. Port `8787` is exposed.

Requests are routed by `Host`, not by port. An app answers to `NAME.localhost` (its `name` in the wrangler file) and to the hosts in its
`routes`. To serve `hello` on a real name, add `"routes": ["hello.example.com"]` to its wrangler file and send that `Host`, or put a
reverse proxy that forwards it in front. A request for a host no app claims gets a 404. HTTPS is the proxy's job.

## Permissions

Both images run as user and group `65532`, by number. A named volume starts out owned by that user. A bind mount keeps the owner of the
host directory, so give the folder to the user (`chown 65532:65532 DIR`) or run the container as yourself
(`--user "$(id -u):$(id -g)"`, with a writable `/data`). A `/data` that belongs to someone else stops the daemon at start with
`cannot use /data as the state directory (it must be a directory of yours)`.

Serving needs no privileges. This runs the slim image with the tightest settings the daemon works with:

```
docker run -d --name sproutd -p 8787:8787 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v apps:/apps:ro -v sproutd-data:/data ghcr.io/sproutboat/sproutd:slim
```

sproutd serves in open mode: every app runs as the container's user, limited by rlimits only, and apps share the container. The
container is the boundary, so run apps you trust, or one container per party.

## Stopping, health and probes

- `docker stop` sends SIGTERM. The daemon keeps serving for 5 seconds, so a load balancer can see `/ready` turn 503, then finishes the
  requests in flight and exits with status 0. A stop takes about 6 seconds. Docker waits 10 seconds by default; for long requests,
  use `docker stop --time 30` or `--stop-timeout 30`. `SPROUTD_SHUTDOWN_DELAY_MS=0` (or `--shutdown-delay-ms 0`) removes the 5 seconds.
- The image has a health check: `sproutd health`, which asks the daemon's admin socket and needs no `curl`. `docker ps` shows
  `healthy` after a few seconds.
- For an orchestrator, `GET /ready` on the listen port answers 200 while serving and 503 once SIGTERM arrived. It answers for any
  `Host` that no app claims, so a probe can use the pod's address. In Kubernetes, set `terminationGracePeriodSeconds` above 5 seconds
  plus the longest request, and `runAsNonRoot: true` works as the user is numeric.

## Compiling in a container

- **Memory.** A plain app compiles in about 1 GB, an Effect-style app peaks at 2.5 to 3 GB. Give the build container `--memory 4g`.
- **Zig.** The first compile downloads Zig 0.16.0 (about 55 MB, 400 MB unpacked) into `/cache`, with its SHA-256 checked, trying shuffled
  community mirrors from `ziglang.org/download/community-mirrors.txt` and then ziglang.org. Keep `/cache` in a volume and it happens once.
  Each attempt gives up after 150 seconds (`SPROUTD_DOWNLOAD_TIMEOUT_MS`); a timeout, network error or HTTP 408/429/5xx on the final source is
  retried up to three times (`SPROUTD_DOWNLOAD_ATTEMPTS`). Set `SPROUTD_ZIG_MIRROR` to one mirror base that serves
  `<mirror>/0.16.0/<archive>`, mount a verified archive and name it in `SPROUTD_ZIG_ARCHIVE`, or fill the cache volume from a machine that
  can reach it. The image does not carry Zig: it would make every pull 55 MB larger for a step that happens once.
- **Bun.** The image brings the Bun the kit needs. `--use-system-bun` is not needed.
- **As a build stage.** The full image works as the first stage of your own image, and the slim image as the last:

```
FROM ghcr.io/sproutboat/sproutd AS build
COPY --chown=65532:65532 hello /src
RUN sproutd build /src --out /apps/hello

FROM ghcr.io/sproutboat/sproutd:slim
COPY --from=build /apps /apps
```

## Architectures

A compiled module is for one architecture: an `arm64` image serves modules compiled for arm64. Compile with the full image of the
architecture that will serve, run on a machine of that architecture, or with the kit of the other architecture
([docs/kit.md](kit.md): a kit links for its own target from any host). To publish one tag for both architectures, build and push each
architecture on a machine of its own, then join them:

```
docker buildx imagetools create -t myapp:1 myapp:1-amd64 myapp:1-arm64
```

A `docker buildx build --platform linux/arm64` on an x86-64 machine runs the build stage under emulation. That has not been tested
with the compile, and the daemon itself did not start under qemu in our tests, so build each architecture natively.

A module of the wrong architecture does not load, and the daemon does not say so up front: it starts and lists the app, but the app never
starts. A request gets `503 app restarting`, `sproutd list` shows the app as `restarting`, and `sproutd logs APP` ends with
`cannot open shared object file: No such file or directory` (the dynamic loader's wording for a file built for another architecture).
Recompile with the image of the architecture that serves.

## Settings

The default command is `serve --listen 0.0.0.0:8787 --data-dir /data /apps`. To change anything, give the whole command: for example
`serve --listen 0.0.0.0:8787 --data-dir /data --reap-ms 60000 /apps`. `docker run IMAGE serve --help` lists every option. These
environment variables are read: `SPROUTD_SHUTDOWN_DELAY_MS` and `SPROUTD_VERBOSE=1` for serve, and `SPROUTD_STATE` (set to `/data` in the
image) for the client commands. Secrets go in `.dev.vars` or `secrets.env` next to an app's wrangler file in the apps folder, as on a host.

Commands of the daemon run inside a started container with `docker exec`:

```
docker exec sproutd /opt/sproutd/daemon/sproutd list
docker exec sproutd /opt/sproutd/daemon/sproutd logs hello
```

(`sproutd` is on the `PATH` in `:latest`.)

## What is in an image

`docker inspect` shows the labels: `org.opencontainers.image.version` is the release, `org.opencontainers.image.revision` the commit. Both
images hold the release's own files, unpacked: `/opt/sproutd/daemon` has the daemon (`sproutd`, `native-host` and the libraries), with
`VERSION`, `LICENSE`, `NOTICE` and `THIRD-PARTY.md`. `:latest` also has `/opt/sproutd/kit` and `/opt/sproutd/bun`. The slim image is
`gcr.io/distroless/base-nossl-debian12:nonroot` plus the daemon, and has no shell. The full image is `debian:bookworm-slim` plus
`ca-certificates` and `xz-utils`. Both bases are pinned by digest in `docker/slim.Dockerfile` and `docker/full.Dockerfile`.

Build an image from a release's files with `docker/build.sh` (see its header); the Dockerfiles are the whole recipe.
