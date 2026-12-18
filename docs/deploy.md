# Deploy on a home server

The same `docker compose up`, left running on a computer that's always on, with the Tailscale service in front
of it: the dashboard is then at `https://school.<your-tailnet>.ts.net` for your own devices and nobody else.
To try it on one computer first, see the [quick start](../README.md#quick-start).

1. In the Tailscale admin console, turn on MagicDNS and HTTPS certificates (the DNS page),
   then create an auth key (Settings → Keys → Generate auth key; not reusable, not
   ephemeral). The key is required: without one the container prints a login link but
   gives up on it after about a minute and starts over with a new one.
2. On the server, clone the repository and make the two files it reads:

   ```bash
   git clone https://github.com/HuNtErJ1324/school-dash.git
   cd school-dash
   cp .env.example .env                                  # then fill it in, below
   cp config/config.example.yaml config/config.yaml      # then edit it: your courses, colors, hours
   ```

   In `.env`, set `COMPOSE_PROFILES=tailscale` and `TS_AUTHKEY`, your `CANVAS_FEED_URL`, and
   `ANTHROPIC_API_KEY` for the planner and tutor ([the planner and tutor](agent.md) has the optional
   ChatGPT models and &Tutor).
3. `docker compose up -d`. The first start builds the image, which takes a few minutes.
4. Open `https://school.<your-tailnet>.ts.net`. On your phone, use Share → Add to Home
   Screen to get it as an app.

In the admin console, turn off key expiry for the `school` machine, or it drops off your tailnet after 180
days. The auth key is used only on the first start; the node's identity is then kept in the `tailscale-state`
volume.

## Keeping it running

The services restart on their own, and come back when the server does (as long as Docker starts at boot).

- After editing `config/config.yaml`, run `docker compose restart app`.
- After editing `.env`, run `docker compose up -d` (a restart doesn't re-read it).
- To update: `git pull`, then `docker compose up -d --build`. Both services run the one image it builds; the one
  it replaces stays on disk, untagged, until `docker image prune` removes it.
- `docker compose logs -f app agent` shows what they're doing; **Setup** in the dashboard sums up what's
  connected.

The dashboard has no login of its own. It's published on the server itself only (`127.0.0.1:8000`, or
`PORT` in `.env`), and Tailscale reaches it inside Docker's network, so a device that isn't on your tailnet
can't reach it. Don't publish the port wider.

## Your data

Everything the dashboard keeps is in `data/`: the database (`dashboard.db`), the library, pasted session
cookies (`cookies.json`), the agent's home and workspace, and the demo (`data/demo`, until you delete it).
That's the folder to back up; stop the services first (`docker compose stop`) for a consistent copy of the
database.

Both services run as whoever owns `data/`, so what they write stays yours to read, back up and delete. On a
fresh clone that's you. If Linux says `data/` isn't writable (it belongs to someone else, or to root), set
`PUID` and `PGID` in `.env` to your `id -u` and `id -g`, then `docker compose up -d`.

## Moving from an earlier version

Earlier versions kept the config at the top of the repository, mounted prime-agent from the server, always
started Tailscale, and had voice (the GPU `speech` service, and `hex`) and a Canvas tab. After `git pull`:

1. Move the config into `config/`: `mv config.yaml config/`. Until then the dashboard runs the demo, and
   says where your config should go; your data in `data/` is untouched, and the demo keeps to `data/demo`.
2. Add `COMPOSE_PROFILES=tailscale` to `.env` (in place of `COMPOSE_PROFILES=hex`, if it's there): the
   Tailscale service is now off unless you turn it on. Its identity is kept in the same volume, so it needs no
   new auth key.
3. `PRIME_AGENT_DIR` isn't needed any more: prime-agent is built into the image. Delete it from `.env`, or,
   to keep running the agent on the server's own prime-agent, copy
   [docker-compose.override.example.yml](../docker-compose.override.example.yml) to
   `docker-compose.override.yml`. `HEX_DIR` can go too.
4. `docker compose up -d --build --remove-orphans`. `--remove-orphans` stops the old `speech` and `hex`
   containers, which nothing starts any more.
5. The speech models (about 2 GB) are still in a Docker volume. `docker volume rm <folder>_speech-models`
   deletes them, with your clone's folder name for `<folder>` (`docker volume ls` lists it).

Dictation and read-aloud are gone, so nothing needs a GPU. The Canvas tab is gone too: a canvas you asked the
tutor from on it is now a Tutor session, which opens it beside its chat. A canvas from that tab that never asked
the tutor is kept in `data/dashboard.db`, but nothing shows it any more.
