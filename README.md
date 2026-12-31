# XC Web Player

A self-hosted web IPTV player for **Xtream Codes (XC)** portals. It logs in with your XC server URL, username, and password, then lets you browse and play:

- **Live TV** (channels + EPG/program guide)
- **Movies (VOD)**
- **Series** (seasons & episodes)

The UI is dark-mode by default and runs as a single Docker container.

## Features

- XC login (server URL + username/password)
- Live TV channel browser with category filtering and search
- EPG / programme guide for the selected channel (short EPG)
- VOD movie browser with posters, details, and playback
- Series browser with season/episode picker
- Built-in server-side proxy for API and stream requests (helps with CORS and keeps credentials off the browser URL bar)
- **HLS (`.m3u8`)** playback via bundled `hls.js` (with native Safari HLS fallback)
- **Raw MPEG-TS (`.ts`)** playback via bundled `mpegts.js` — auto-detects whether your panel serves HLS or TS
- Automatic stream format detection (`/api/probe`) and visible player status/diagnostics (**Diagnose** buttons)
- Docker-ready

## Quick start (Docker)

### Docker Compose (recommended)

```bash
docker compose up --build -d
```

Then open:

- http://localhost:3000

### Docker

```bash
docker build -t xc-web-player .
docker run --rm -p 3000:3000 --name xc-web-player xc-web-player
```

## Deploy on a VPS with Portainer

This project is easiest to deploy in Portainer as a **Stack from a Git repository** (Portainer builds the image on the VPS). It can also be deployed as a local build/upload, but Git is the smoothest path.

### Option A (recommended): Portainer Stack from Git repository

1. Put this project folder in a Git repository (GitHub/GitLab/Gitea, etc.).
2. In Portainer, go to **Stacks** → **Add stack**.
3. Choose **Repository** (Git).
4. Fill in:
   - **Repository URL**: your repo URL
   - **Repository reference**: your branch (e.g. `refs/heads/main`)
   - **Compose path**: `docker-compose.yml` (or the path if the project is in a subfolder)
5. (Optional) Enable **GitOps updates** if you want Portainer to redeploy on changes.
6. Deploy the stack.

After deploy, open:

- `http://YOUR_VPS_IP:3000`

### Option B: Upload / local build on the VPS (no registry)

If you copy the project files to the VPS (e.g. `/opt/xc-web-player`), you can run:

```bash
cd /opt/xc-web-player
docker compose up --build -d
```

Or create a Portainer stack and paste the `docker-compose.yml` content, but note: **Portainer "Web editor" stacks cannot build from local files unless the files are already on the host in a build context Portainer can access**. For that reason, Option A (Git) is usually simpler.

### VPS checklist

- Open port **3000** in your VPS firewall/security group (or change the port mapping).
- If you want a domain + HTTPS, put it behind a reverse proxy (Nginx Proxy Manager, Traefik, Caddy, etc.) and forward to container port `3000`.
- The app has no built-in auth. If exposed publicly, restrict access (VPN/IP allowlist/reverse-proxy auth).

### Reverse proxy (recommended for public access)

Run the container on an internal port and terminate TLS at your proxy. Example compose mapping for a local-only bind:

```yaml
ports:
  - "127.0.0.1:3000:3000"
```

Then proxy `https://your-domain` -> `http://127.0.0.1:3000`.

## Local run (Node.js)

Requires Node.js 18+ (Node 20 recommended).

```bash
npm install
npm start
```

Open http://localhost:3000

## How to use

1. Open the web app.
2. Enter your XC portal details:
   - **Server URL**: e.g. `http://example.com:8080` (include port if required)
   - **Username**
   - **Password**
3. Browse using the tabs:
   - **TV**: pick a category, select a channel, watch live and view EPG
   - **Movies**: pick a category, open a movie, press **Play movie**
   - **Series**: pick a series, choose a season/episode to play

## Configuration

| Environment variable | Default | Description |
|---|---:|---|
| `PORT` | `3000` | Port the web server listens on |
| `ALLOW_SELF_SIGNED` | unset | Set to `1` if your XC panel uses a self-signed HTTPS certificate |

Example:

```bash
docker run --rm -p 8080:8080 -e PORT=8080 xc-web-player
```

## Notes / limitations

- **Credentials:** Credentials are sent to this app's server so it can authenticate with your XC panel and proxy requests. They are kept in memory on the server and in your browser's `sessionStorage` (cleared when the tab closes); they are not written to disk by this app. Using `sessionStorage` + auth headers means a container restart/redeploy won't break your active session.
- **HLS and TS playback:** Before playing a channel, the app probes both `.m3u8` (HLS via `hls.js`) and `.ts` (raw MPEG-TS via `mpegts.js`) and verifies that the first HLS segment is actually fetchable. If HLS segments are blocked by the provider's CDN (e.g. `403`), it automatically switches to raw MPEG-TS. Segment/stream requests are proxied with browser-like headers (including cookies/Referer from the playlist) and automatically retry with alternate header profiles on `401`/`403` (anti-hotlink protection).
- **Diagnose button:** Shows HTTP status, content-type, stream header bytes, plus deep HLS checks (rewritten playlist lines, first segment URL, per-header-profile results, and `/api/seg` proxy check) — useful when reporting provider issues.
- **Movies / Series:** Playback uses the container/extension reported by the panel (often `.mp4`), with HLS/TS detection as needed. Formats like `.mkv` may not play in all browsers.
- **EPG:** The app uses the XC `get_short_epg` endpoint for the selected live channel. If a provider does not supply EPG data, the panel will show "EPG unavailable".
- **Large portals:** For very large channel/VOD lists, the UI caps rendered items per view and encourages search/filtering to keep the page responsive.
- **Security:** This is intended for personal/self-hosted use. If you expose it to the internet, put it behind HTTPS and appropriate access controls (the app itself does not add its own login gate beyond the XC login).

## Project structure

```text
.
├── server.js            # Express server + XC API/stream proxy
├── public/
│   ├── index.html       # UI
│   ├── style.css        # Dark theme styles
│   └── app.js           # Frontend logic
├── Dockerfile
├── docker-compose.yml
├── package.json
└── README.md
```

## Health check

The container exposes a health endpoint:

- `GET /api/health` -> `{ "ok": true }`
