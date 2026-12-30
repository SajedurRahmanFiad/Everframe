# Everframe — Architecture, Infrastructure & VPS Deployment Reference

Complete technical reference for **Everframe**, a private two-person synchronized movie-watching web application built for **Fiad** and **Habi**.

This document reflects the exact codebase architecture, routes, events, schema, security controls, and resource limits required to deploy and operate Everframe reliably on a small Linux VPS.

---

## 1. System Overview & Target Infrastructure

Everframe is designed specifically for **two simultaneous authenticated viewers**—not public traffic—prioritizing privacy, deterministic sync, low RAM/CPU overhead, and simplicity.

### Target VPS Baseline
| Resource | Baseline | Design Impact |
| --- | --- | --- |
| RAM | **1 GB** (+ recommend 1 GB swap) | No real-time transcoding, no buffering whole movies in RAM; chunked disk-streamed uploads and HTTP `206` Range streaming. |
| CPU | **1 vCPU** | FFmpeg only uses stream-copy (`-c copy`) for optional HLS packaging and single-frame thumbnail extraction. |
| Disk | **5 GB** | Default `MAX_STORAGE_BYTES` = 4 GB, `MAX_UPLOAD_BYTES` = 3 GB; single active movie recommended; periodic cleanup sweep removes expired chunks/sessions. |
| OS | Linux (Ubuntu 22.04 / 24.04 LTS recommended) | Systemd service + Nginx reverse proxy + Let's Encrypt TLS. |
| Runtime | **Node.js 22.x** (required) | Uses built-in `node:sqlite` (`DatabaseSync`)—no native `better-sqlite3` compilation needed. |
| Media Tools | **FFmpeg & FFprobe** (optional but strongly recommended) | Enables strict H.264/AAC codec inspection, thumbnails, and optional fMP4 HLS packaging. |

### Domain & HTTPS Requirement
- **HTTPS is mandatory in production** for:
  1. `Secure` + `HttpOnly` session cookies (`pt_session`).
  2. Browser camera and microphone access (`navigator.mediaDevices.getUserMedia`).
  3. Secure WebSockets (`wss://`) and WebRTC peer connections.
- Recommended single-domain setup (simplest cookie/CORS/CSRF behavior):
  - `https://watch.yourdomain.com` serves the React SPA, REST API (`/api/*`), Socket.IO (`/socket.io/*`), thumbnails, and private Range/HLS streams.

---

## 2. High-Level Architecture

```
                         ┌──────────────────────────────┐
  Fiad's Browser         │       Nginx (Port 443)       │
  (Desktop / Mobile) ───►│  TLS (Let's Encrypt)         │
                         │  • /socket.io/* → WS upgrade │
  Habi's Browser         │  • /api/* → Express proxy    │
  (Desktop / Mobile) ───►│  • /* → Express / static     │
                         └──────────────┬───────────────┘
                                        │ HTTP (127.0.0.1:3000)
                                        ▼
                         ┌──────────────────────────────┐
                         │  Everframe Server (Node 22)  │
                         │  dist/server.mjs             │
                         │  • Express REST API          │
                         │  • Socket.IO real-time hub   │
                         │  • Cleanup scheduler (30m)   │
                         └──────┬───────────────┬───────┘
                                │               │
              ┌─────────────────▼───┐      ┌────▼──────────────────┐
              │ SQLite (WAL mode)   │      │ Filesystem Storage    │
              │ data/database/      │      │ (outside public dir)  │
              │ private-together    │      │ • data/movies/        │
              │ .sqlite             │      │ • data/hls/           │
              └─────────────────────┘      │ • data/thumbnails/    │
                                           │ • data/uploads/       │
                                           └───────────────────────┘

  Live Camera & Mic: WebRTC P2P directly between Fiad & Habi browsers
  (Socket.IO only relays SDP offers/answers & ICE candidates; zero media hits the VPS)
```

---

## 3. Repository & Codebase Structure

```text
/
├── server.ts                  # Express + HTTP + Socket.IO entrypoint (dev Vite middleware / prod dist/)
├── server/
│   ├── config.ts              # Environment parsing, paths, limits, ID & path-traversal helpers
│   ├── db.ts                  # node:sqlite schema, migrations, scrypt password hashing, queries
│   ├── auth.ts                # Cookie auth, sessions, CSRF, origin validation, login rate limit
│   ├── routes.ts              # All /api/* REST endpoints, HTTP 206 streaming, HLS segment delivery
│   ├── socket.ts              # Socket.IO room state, sync engine wiring, Whispers, WebRTC signaling
│   ├── uploads.ts             # Resumable 2 MB disk-streamed chunked upload lifecycle & deletion
│   ├── media.ts               # FFprobe validation, MP4 ftyp fallback, thumbnail & HLS stream-copy
│   └── cleanup.ts             # Periodic sweep (every 30 min) for expired sessions & stale temp chunks
├── shared/
│   ├── types.ts               # Shared TypeScript contracts, reaction/speed allowlists
│   ├── syncEngine.ts          # Pure drift correction, expected position, together-buffer state machine
│   ├── syncEngine.test.ts     # node:test unit tests for sync math & format helpers
│   └── format.ts              # Timecode, byte size, title derivation, initials formatters
├── src/
│   ├── main.tsx               # React 19 root mount
│   ├── index.css              # Tailwind v4 (@import "tailwindcss";) + custom cinema theme tokens
│   ├── App.tsx                # Auth bootstrap, Socket.IO lifecycle, room/home orchestration, toasts
│   ├── lib/
│   │   ├── api.ts             # Fetch wrapper with credentials: 'include' & X-Requested-With header
│   │   ├── uploadClient.ts    # Client-side chunked uploader with pause/resume/retry/speed/ETA
│   │   └── useLiveMedia.ts    # WebRTC P2P hook (camera/mic toggles, polite-peer negotiation, errors)
│   └── components/
│       ├── AuthScreen.tsx     # Private sign-in & first-run 2-account setup (if .env users unset)
│       ├── TopBar.tsx         # Minimal header (Everframe wordmark + single primary right button)
│       ├── HomeScreen.tsx     # Greeting, active movie or empty state, co-viewer & shelf space, sign out
│       ├── WatchRoom.tsx      # "Our little corner" layout, camera/mic header controls, mobile tabs
│       ├── VideoPlayer.tsx    # Custom HTML5 + hls.js player, synced controls, steady Replay/Waiting UI
│       ├── ChatPanel.tsx      # "Whispers" chat, seen receipts, emoji reactions, docked camera slot
│       ├── LiveCameraPanel.tsx# Docked (desktop) & draggable floating (mobile/fullscreen) camera view
│       ├── UploadModal.tsx    # "Bring a movie" resumable drag-and-drop modal / mobile bottom sheet
│       └── ConfirmDialog.tsx  # In-app confirmation modal (never uses window.alert/confirm)
├── .env.example               # Template for environment variables
├── metadata.json              # App metadata & iframe permissions (["camera", "microphone"])
├── package.json               # Scripts & dependencies
└── vite.config.ts             # Vite build config + copies src/assets/ into dist/
```

### Recommended VPS Filesystem Layout
Keep all private data **outside** any publicly served web root:

```text
/opt/everframe/
├── app/                       # Cloned/deployed repository + built dist/
│   ├── .env                   # Production environment variables (chmod 600)
│   └── dist/
│       ├── index.html         # Static React frontend built by Vite
│       ├── assets/            # Bundled JS/CSS
│       ├── src/assets/        # Copied static cinema images
│       └── server.mjs         # Bundled Node ESM backend built by esbuild
└── data/                      # Set DATA_DIR="/opt/everframe/data"
    ├── database/
    │   ├── private-together.sqlite
    │   ├── private-together.sqlite-wal
    │   └── private-together.sqlite-shm
    ├── movies/                # Final validated MP4 files
    ├── hls/                   # Optional stream-copy fMP4 HLS segments + playlists
    ├── thumbnails/            # Extracted single-frame JPEG posters
    └── uploads/               # Temporary 2 MB chunk directories (auto-cleaned)
```

---

## 4. Tech Stack & Build Scripts

### Core Stack
- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide icons, `hls.js`, `socket.io-client`.
- **Backend**: Node.js 22 (ESM), Express 4, Socket.IO 4, Zod 4, `dotenv`, built-in `node:sqlite` (`DatabaseSync`), built-in `node:crypto` (`scrypt`, HMAC-SHA256).
- **Media**: HTML5 `<video>` (MP4 Range streaming) + `hls.js` (HLS fallback/toggle, native on Safari), FFmpeg & FFprobe.
- **Live Camera/Mic**: Browser WebRTC (`RTCPeerConnection` + `MediaDevices.getUserMedia`).

### `package.json` Scripts
| Script | Command | Purpose |
| --- | --- | --- |
| `npm run dev` | `tsx server.ts` | Starts Express + Socket.IO + Vite dev middleware on `PORT` (default `3000`). |
| `npm run build` | `vite build && esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/server.mjs` | Compiles frontend to `dist/` and bundles server to `dist/server.mjs`. |
| `npm start` | `node dist/server.mjs` | Production server (serves static `dist/` + API + Socket.IO + streams). |
| `npm run lint` | `tsc --noEmit` | Full TypeScript check across server, shared, and client. |
| `npm test` | `tsx --test shared/syncEngine.test.ts` | Runs pure sync/buffer/format unit tests via `node:test`. |
| `npm run clean` | `rm -rf dist` | Removes build output. |

---

## 5. Environment Variables Reference

All variables are read by `server/config.ts` via `dotenv`. Create `.env` from `.env.example` and restrict permissions (`chmod 600 .env`). Never commit `.env`.

| Variable | Required in Prod | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | Port Express listens on (binds to `0.0.0.0`). |
| `NODE_ENV` | **Yes** | `development` | Set to `production`. Enables static `dist/` serving and enforces `Secure` session cookies. |
| `APP_URL` | **Yes** | `""` | Canonical public URL, e.g. `https://watch.yourdomain.com`. Used in origin checks. |
| `DATA_DIR` | **Yes** | `./data` | Root directory for SQLite, movies, HLS, thumbnails, and temp uploads (e.g. `/opt/everframe/data`). |
| `SESSION_SECRET` | **Yes** | random per boot | Long random hex string (`openssl rand -hex 32`). Used for HMAC-SHA256 hashing of session tokens. **If omitted, all sessions invalidate on every restart.** |
| `ALLOWED_ORIGINS` | Optional | `""` | Comma-separated extra allowed origins (leave blank when frontend & backend share the same origin). |
| `MAX_STORAGE_BYTES` | No | `4294967296` (4 GB) | Hard storage cap across `movies/`, `hls/`, `thumbnails/`, and `uploads/`. Keep ~1 GB free on a 5 GB VPS for OS/logs/SQLite. |
| `MAX_UPLOAD_BYTES` | No | `3221225472` (3 GB) | Max single movie file size accepted during upload initialization. |
| `UPLOAD_CHUNK_BYTES` | No | `2097152` (2 MB) | Chunk size used by the resumable uploader. Matches Nginx `client_max_body_size`. |
| `SESSION_TTL_HOURS` | No | `168` (7 days) | Cookie and DB session lifetime in hours. |
| `MOVIE_RETENTION_HOURS` | No | `0` (disabled) | If `> 0`, cleanup deletes movies older than this threshold unless actively playing. |
| `ENABLE_HLS_PACKAGING` | No | `true` | If `true` and FFmpeg exists, creates stream-copy fMP4 HLS segments (`-c copy`). Set `false` to save disk space (MP4 Range streaming still works). |
| `USER1_USERNAME` | Recommended | `""` | Login username for account 1 (e.g. `fiad`). |
| `USER1_PASSWORD` | Recommended | `""` | Password for account 1 (hashed with `scrypt` into SQLite on boot; never stored plaintext in DB). |
| `USER1_DISPLAY_NAME` | Recommended | `""` | Display name shown in UI (e.g. `Fiad`). |
| `USER2_USERNAME` | Recommended | `""` | Login username for account 2 (e.g. `habi`). |
| `USER2_PASSWORD` | Recommended | `""` | Password for account 2. |
| `USER2_DISPLAY_NAME` | Recommended | `""` | Display name shown in UI (e.g. `Habi`). |

### Important Notes on Accounts
- If both `USER1_*` and `USER2_*` are set in `.env`, the server syncs them into SQLite on boot.
- If they are omitted and the database has 0 users, the app presents a one-time inline setup form (`POST /api/auth/setup`) that permanently locks once 2 accounts exist.
- **Renaming usernames later**: `syncEnvUsers` matches existing accounts by `username`. If you rename `USER1_USERNAME` or `USER2_USERNAME` after initial creation, either update the `users` table rows in SQLite or delete `data/database/private-together.sqlite*` and restart (deleting resets movies/messages metadata).

---

## 6. Security & Privacy Architecture

- **No public registration**: Strictly capped at 2 authorized accounts.
- **Password storage**: `crypto.scryptSync(password, salt, 64)` with per-user 16-byte random salt and `crypto.timingSafeEqual` verification.
- **Session management**:
  - Opaque 32-byte `base64url` session token stored in cookie `pt_session`.
  - Database stores only HMAC-SHA256 hash (`SESSION_SECRET`) of the token—never the raw token.
  - Cookie flags in production/HTTPS: `HttpOnly; Secure; SameSite=None; Partitioned; Path=/` (falls back to `HttpOnly; SameSite=Lax` on plain HTTP `localhost`).
- **Route protection**: Every `/api/*` endpoint (except `/api/auth/me`, `/api/auth/setup`, `/api/auth/login`) requires a valid session cookie. Media streams (`/api/stream/:movieId`, `/api/hls/:movieId/:filename`, `/api/movies/:id/thumbnail`) are also auth-protected.
- **Socket.IO protection**:
  - `allowRequest` strictly validates `Origin` against `X-Forwarded-Host` / `Host`, `APP_URL`, and `ALLOWED_ORIGINS` (prevents CSWSH while supporting reverse proxies).
  - Matching CORS headers are attached dynamically via `io.engine.on('headers', ...)`.
  - Handshake middleware (`io.use`) authenticates the `pt_session` cookie before accepting any socket.
- **CSRF protection**: Mutating REST requests (`POST`, `PUT`, `DELETE`) verify `Origin` against `isAllowedOrigin` and require `X-Requested-With: PrivateTogether` when `Origin` is absent.
- **Input validation & safety**:
  - All REST and Socket.IO payloads validated with Zod schemas.
  - Parameterized SQLite queries everywhere.
  - `resolveInside(baseDir, relativePath)` blocks null bytes and path traversal (`../`) for uploads, movies, thumbnails, and HLS files.
  - Storage filesystem paths are never returned in API responses.
  - Reaction emojis are validated against `ALLOWED_REACTIONS` (`['❤️', '😂', '😮', '😢', '👏', '✨']`).
  - Playback rates are validated against `ALLOWED_PLAYBACK_RATES` (`[0.75, 1, 1.25, 1.5, 2]`).
  - **Rate limits**:
    - Login: in-memory limiter (12 failed attempts per IP per 5 minutes).
    - Whispers chat: max 15 messages per user per 10 seconds.
- **Reverse proxy note**: `app.set('trust proxy', 1)` is enabled so `req.secure` and `X-Forwarded-Proto` / `X-Forwarded-Host` work properly behind Nginx.

---

## 7. Database Schema (SQLite / `node:sqlite`)

SQLite runs with `PRAGMA journal_mode = WAL;`, `PRAGMA foreign_keys = ON;`, and `PRAGMA busy_timeout = 5000;`.

1. **`users`**
   - `id` (PK), `username` (UNIQUE NOCASE), `password_hash`, `display_name`, `created_at`
2. **`sessions`**
   - `token_hash` (PK), `user_id` (FK → `users.id` CASCADE), `expires_at`, `created_at`
3. **`movies`**
   - `id` (PK), `title`, `original_filename`, `file_path`, `file_size`, `mime_type`, `duration`, `codec_info` (JSON), `hls_path`, `thumbnail_path`, `upload_status`, `created_by` (FK → `users.id` CASCADE), `created_at`
4. **`rooms`**
   - `id` (PK, default room `'cinema'`), `room_code` (UNIQUE), `movie_id` (FK → `movies.id` SET NULL), `status` (`'paused' | 'playing'`), `playback_position`, `updated_at` (epoch ms), `seq` (monotonic integer), `sync_mode` (always `'together'`), `host_user_id`, `created_at`
5. **`messages`**
   - `id` (PK), `room_id` (FK → `rooms.id` CASCADE), `sender_id` (FK → `users.id` CASCADE), `message`, `seen_at` (nullable ISO timestamp; safe `ALTER TABLE` migration included), `created_at`
6. **`message_reactions`**
   - Composite PK (`message_id`, `user_id`, `emoji`), `created_at`; FK `message_id` → `messages.id` CASCADE, FK `user_id` → `users.id` CASCADE
7. **`upload_sessions`**
   - `id` (PK), `user_id`, `filename`, `title`, `total_size`, `uploaded_size`, `chunk_size`, `total_chunks`, `uploaded_chunks` (JSON), `temporary_path`, `generate_hls`, `status` (`uploading | merging | validating | packaging | completed | failed | cancelled`), `error_message`, `expires_at`, `created_at`

---

## 8. Media Pipeline & Streaming

### Supported Video Format
- **Container**: MP4 (`.mp4`)
- **Video codec**: H.264 (`avc1`)
- **Audio codec**: AAC (optional if silent, rejected if incompatible e.g. DTS/AC3)
- Incompatible formats (MKV, HEVC/H.265, AVI, etc.) are rejected with a clear explanation instead of attempting heavy CPU transcoding.

### Resumable Upload Lifecycle
1. **`POST /api/uploads`**: Checks free disk space against `MAX_STORAGE_BYTES`, creates an `upload_sessions` row and temp dir in `data/uploads/<id>/`.
2. **`PUT /api/uploads/:id/chunks/:chunkIndex`**: Streams raw binary 2 MB chunk directly to disk (never buffers the whole movie in RAM). Client supports pause, resume, retry, cancel, progress %, speed, and ETA.
3. **`POST /api/uploads/:id/complete`**:
   - **Merging**: Streams chunks sequentially into a single MP4 file in `data/movies/`.
   - **Validating**: Runs `ffprobe` (or checks MP4 `ftyp` magic signature if FFprobe is absent) to verify container, codecs, duration, dimensions, and FPS.
   - **Thumbnail**: Runs FFmpeg to extract a single JPEG poster into `data/thumbnails/`.
   - **Optional HLS packaging** (`ENABLE_HLS_PACKAGING=true` and FFmpeg installed): Segments into fMP4 HLS playlist using **stream copy (`-c copy`, zero re-encoding)** into `data/hls/<movieId>/`.
     - *Disk tip on 5 GB VPS*: HLS roughly **duplicates** the movie size on disk (e.g., 1.2 GB MP4 + ~1.2 GB HLS). Set `ENABLE_HLS_PACKAGING=false` if uploading movies larger than ~1.8 GB on a 5 GB disk!
   - Emits `movie:uploaded` over Socket.IO and removes temp chunk directory.

### Playback Streaming
- **Direct MP4 (`GET /api/stream/:movieId`)**: Full HTTP `206 Partial Content` byte-range streaming via `fs.createReadStream({ start, end })`. Low memory footprint, instant seeking.
- **HLS (`GET /api/hls/:movieId/:filename`)**: Serves playlist (`.m3u8`) and fMP4 segments (`.m4s` / `.mp4`) behind auth with safe filename validation.
- **Client toggle**: Each viewer can independently choose **MP4** or **HLS** (when HLS exists) without affecting the partner's timeline sync.

### Automated Cleanup (`server/cleanup.ts`)
Runs once at startup and every **30 minutes**:
1. Deletes expired auth sessions from `sessions`.
2. Removes expired (`24h` TTL), failed, or cancelled upload session chunk directories.
3. Removes orphaned directories inside `data/uploads/` older than 15 minutes (skipped if an upload is actively processing).
4. Optional auto-deletion of movies older than `MOVIE_RETENTION_HOURS` (disabled when `0`, skips actively playing movies).

---

## 9. REST API Reference

All routes are prefixed with `/api`. Except where marked *Public*, all require the `pt_session` HTTP-only cookie.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/auth/me` | Public | Returns `{ setupRequired, configuredViaEnv, userCount, user, partner }`. |
| `POST` | `/api/auth/setup` | Public (locked after 2 users) | First-run creation of the 2 authorized accounts. |
| `POST` | `/api/auth/login` | Public (rate-limited) | Authenticates username/password, sets `pt_session` cookie. |
| `POST` | `/api/auth/logout` | Auth | Deletes session from DB and clears cookie. |
| `GET` | `/api/system/storage` | Auth | Returns used/max/available bytes, FFmpeg/HLS availability, chunk & upload limits. |
| `GET` | `/api/movies` | Auth | Lists available movie(s) (no filesystem paths exposed). |
| `GET` | `/api/movies/:id` | Auth | Returns metadata for a single movie. |
| `GET` | `/api/movies/:id/thumbnail` | Auth | Serves extracted JPEG thumbnail poster. |
| `DELETE` | `/api/movies/:id` | Auth | Deletes movie, thumbnail, HLS dir, DB row, emits `movie:deleted`. |
| `GET` | `/api/uploads/active` | Auth | Returns any in-progress resumable upload session. |
| `POST` | `/api/uploads` | Auth | Creates a new resumable upload session. |
| `PUT` | `/api/uploads/:id/chunks/:chunkIndex` | Auth | Streams a single binary chunk to disk. |
| `GET` | `/api/uploads/:id/status` | Auth | Returns uploaded chunk list for resume recovery. |
| `POST` | `/api/uploads/:id/complete` | Auth | Merges chunks, validates via FFprobe, generates thumbnail/HLS. |
| `DELETE` | `/api/uploads/:id` | Auth | Cancels upload session and removes temp chunk directory. |
| `POST` | `/api/rooms` | Auth | Ensures room exists / sets active movie (`syncMode` locked to `'together'`). |
| `GET` | `/api/rooms/:id` | Auth | Returns room state + persisted Whispers chat history (with `seenAt` & `reactions`). |
| `POST` | `/api/rooms/:id/join` | Auth | Returns current room state + chat history upon entering **Our little corner**. |
| `DELETE` | `/api/rooms/:id/leave` | Auth | Marks HTTP leave completion (authoritative presence lives in Socket.IO). |
| `GET` | `/api/stream/:movieId` | Auth | Streams MP4 with HTTP `206` Range support. |
| `GET` | `/api/hls/:movieId/:filename` | Auth | Serves authenticated HLS playlist/segment files. |

---

## 10. Real-Time Socket.IO Protocol

### Client → Server Events
| Event | Payload | Behavior |
| --- | --- | --- |
| `room:join` | *(none)* | Joins Socket.IO room `'cinema'`, emits `room:state` and `user:joined`. |
| `room:leave` | *(none)* | Leaves room, turns off cam/mic state, **auto-pauses playback** (`partner_left`) if playing. |
| `sync:request` | *(none)* | Requests fresh authoritative `room:state`. |
| `playback:play` | `{ position? }` | **Refused unless both Fiad & Habi are in Our little corner** (emits `playback:blocked` + `playback:pause`). Auto-replays from `0` if at EOF. |
| `playback:pause` | `{ position? }` | Pauses both viewers immediately. Snaps to `duration` with `reason: 'ended'` if within `0.25s` of end. |
| `playback:seek` | `{ position }` | Immediately hard-seeks both viewers (client throttles drag seeks to 80 ms + final emit on release). |
| `playback:rate` | `{ rate }` | Validates against `ALLOWED_PLAYBACK_RATES` (`0.75..2x`) and syncs speed across both players. |
| `playback:buffering` | `{ position? }` | Pauses both viewers together (`reason: 'buffering'`). Ignored within `0.25s` of EOF. |
| `playback:ready` | `{ position? }` | Marks viewer ready; resumes together only when **both** viewers are present and ready. |
| `playback:heartbeat` | `{ position, buffering?, ready?, clientSentAt? }` | Sent every 3 s by active room viewers. Replies with `playback:sync` for drift correction & clock offset. |
| `chat:send` | `{ message }` + ack | Persists Whisper (1–1,000 chars, rate-limited) and broadcasts `chat:message`. |
| `chat:seen` | *(none)* | Marks all unseen partner messages as seen in SQLite and emits `chat:seen`. |
| `chat:react` | `{ messageId, emoji }` | Toggles emoji (allowlist-validated) in `message_reactions` and emits `chat:reaction`. |
| `media:state` | `{ cameraOn, micOn }` | Broadcasts camera/mic toggle state to the room and updates presence. |
| `webrtc:offer` | `{ sdp }` | Relays SDP offer solely to the other user via `socket.to(room.id)`. |
| `webrtc:answer` | `{ sdp }` | Relays SDP answer solely to the other user. |
| `webrtc:ice-candidate` | `{ candidate }` | Relays ICE candidate solely to the other user. |

### Server → Client Events
- Room & presence: `room:state`, `user:joined`, `user:left`, `movie:uploaded`, `movie:deleted`.
- Playback & sync: `playback:play`, `playback:pause`, `playback:seek`, `playback:rate`, `playback:buffering`, `playback:ready`, `playback:sync`, `playback:blocked`.
- Whispers: `chat:message`, `chat:seen`, `chat:reaction`.
- Camera/Mic & WebRTC: `media:state`, `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate`.

### Sync Engine Thresholds (`shared/syncEngine.ts`)
- Expected position accounts for `playbackRate`: `position + ((now - updatedAt) / 1000) * playbackRate`.
- Drift correction:
  - `|drift| < 0.5s` → do nothing.
  - `0.5s ≤ |drift| ≤ 1.5s` → nudge `playbackRate` by `±5%`.
  - `|drift| > 1.5s` → hard seek to expected position.
- **Together-only policy**: Playback cannot start with one viewer absent, automatically pauses if either leaves/disconnects, and never auto-resumes from buffering unless both active viewers are present and ready.
- **End-of-video (EOF) safety**: `onEnded` clears buffering flags, ignores EOF `waiting` events, prevents auto-restart in `onCanPlay`/`applyDriftCorrection`, and displays a steady **Replay** button.

---

## 11. Live Camera & Microphone (WebRTC)

- Pure peer-to-peer WebRTC (`useLiveMedia.ts`)—**zero video/audio passes through the 1 GB VPS**.
- Negotiation uses deterministic **polite peer** logic (`isPolite = partnerId ? userId > partnerId : true`) to avoid offer collisions when both viewers toggle camera/mic simultaneously.
- Default ICE servers:
  - `stun:stun.l.google.com:19302`
  - `stun:stun1.l.google.com:19302`
- **Desktop view**: Docked directly above **Whispers** chat; switches to a draggable floating window during video fullscreen (rendered inside the fullscreen container).
- **Mobile view**: Draggable floating mini-window clamped within the viewport using Pointer Events.
- **Note on strict NAT / cellular networks**: STUN handles most home Wi-Fi connections directly. If two mobile/CGNAT networks fail to connect media peer-to-peer, you can optionally add a self-hosted `coturn` or free/low-cost TURN relay entry to `RTC_CONFIG.iceServers` in `src/lib/useLiveMedia.ts`.

---

## 12. Step-by-Step VPS Deployment Guide

### 1. Prepare Ubuntu VPS & Swap (Recommended for 1 GB RAM)
```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git ffmpeg nginx certbot python3-certbot-nginx ufw

# Create 1 GB swap file to prevent OOM during npm install / build
sudo fallocate -l 1G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# Verify FFmpeg & FFprobe
ffmpeg -version | head -n 1
ffprobe -version | head -n 1
```

### 2. Install Node.js 22 LTS
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # must be v22.x+
```

### 3. Create App Directories & Dedicated User
```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin everframe
sudo mkdir -p /opt/everframe/app /opt/everframe/data
sudo chown -R everframe:everframe /opt/everframe
```

Copy/clone your repository into `/opt/everframe/app`, then configure `.env`:

```bash
cd /opt/everframe/app
cp .env.example .env
chmod 600 .env
```

Example production `.env`:
```env
PORT=3000
NODE_ENV=production
APP_URL="https://watch.yourdomain.com"

DATA_DIR="/opt/everframe/data"
MAX_STORAGE_BYTES=4294967296
MAX_UPLOAD_BYTES=3221225472
UPLOAD_CHUNK_BYTES=2097152
SESSION_TTL_HOURS=168
MOVIE_RETENTION_HOURS=0
ENABLE_HLS_PACKAGING=false   # Set true only if movies stay small (<1.8 GB each on a 5 GB disk)

ALLOWED_ORIGINS=""
SESSION_SECRET="<paste output of: openssl rand -hex 32>"

USER1_USERNAME="fiad"
USER1_PASSWORD="<strong password for Fiad>"
USER1_DISPLAY_NAME="Fiad"
USER2_USERNAME="habi"
USER2_PASSWORD="<strong password for Habi>"
USER2_DISPLAY_NAME="Habi"
```

### 4. Install Dependencies, Verify & Build
```bash
cd /opt/everframe/app
sudo -u everframe npm ci
sudo -u everframe npm test
sudo -u everframe npm run lint
sudo -u everframe npm run build
```
Confirm `dist/index.html` and `dist/server.mjs` exist.

### 5. Create `systemd` Service
Create `/etc/systemd/system/everframe.service`:

```ini
[Unit]
Description=Everframe Private Movie Room
After=network.target

[Service]
Type=simple
User=everframe
Group=everframe
WorkingDirectory=/opt/everframe/app
EnvironmentFile=/opt/everframe/app/.env
ExecStart=/usr/bin/node /opt/everframe/app/dist/server.mjs
Restart=always
RestartSec=3
MemoryMax=700M
StandardOutput=journal
StandardError=journal
SyslogIdentifier=everframe

[Install]
WantedBy=multi-user.target
```

Enable and start:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now everframe
sudo systemctl status everframe
```

### 6. Configure Nginx Reverse Proxy
Create `/etc/nginx/sites-available/everframe`:

```nginx
server {
    listen 80;
    server_name watch.yourdomain.com;

    # Allow 2 MB resumable chunks with small overhead (never buffer huge files)
    client_max_body_size 10m;
    proxy_request_buffering off;

    # WebSocket / Socket.IO endpoint
    location /socket.io/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
    }

    # Streaming endpoints — disable buffering so HTTP 206 Range seeks are instant
    location ~ ^/api/(stream|hls)/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600;
    }

    # API, chunks, and built SPA
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300;
    }
}
```

Enable site, test config, issue TLS certificate:
```bash
sudo ln -s /etc/nginx/sites-available/everframe /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d watch.yourdomain.com
```

### 7. Firewall (UFW)
Never expose port `3000` publicly—only Nginx on `80`/`443` and SSH:
```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
```

---

## 13. Operations, Backups & Troubleshooting

### Common Commands
```bash
# Live server logs
sudo journalctl -u everframe -f

# Restart after editing .env or updating code
sudo systemctl restart everframe

# Check disk usage inside data/
du -sh /opt/everframe/data/*
df -h /

# Safe online SQLite backup
sqlite3 /opt/everframe/data/database/private-together.sqlite ".backup '/opt/everframe/backup.sqlite'"
```

### Quick Troubleshooting
- **Sessions lost after restart**: Verify `SESSION_SECRET` is set to a fixed value in `.env`.
- **Login cookie not persisting**: Confirm `APP_URL` uses `https://`, Certbot TLS is active, and Nginx forwards `X-Forwarded-Proto $scheme` and `X-Forwarded-Host $host`.
- **Socket.IO fails to connect / shows "Offline"**: Verify the `/socket.io/` block in Nginx sends `Upgrade`, `Connection "upgrade"`, `Host`, and `X-Forwarded-Host`, and check `journalctl -u everframe`.
- **Both viewers must be on the exact same domain**: Opening one account on a different preview/domain uses a separate cookie/server instance.
- **Camera/Mic fails**: Verify HTTPS is active (browsers block `getUserMedia` on plain HTTP except `localhost`) and confirm site permissions are allowed. If media connects on Wi-Fi but not cellular data, add a TURN server to `RTC_CONFIG.iceServers` in `src/lib/useLiveMedia.ts`.
- **Out of disk space during upload**: Remember HLS packaging (`ENABLE_HLS_PACKAGING=true`) stores both the MP4 and fMP4 segments. Clear old movies via the Home screen or disable HLS packaging for very large files.
- **Out of memory during `npm ci` / `npm run build`**: Confirm the 1 GB swap file is active (`free -h`).

### Pre-Flight Deployment Checklist
- [ ] DNS `A` record points `watch.yourdomain.com` to the VPS IPv4 address.
- [ ] Node.js `22.x`, `ffmpeg`, `ffprobe`, `nginx`, `certbot` installed.
- [ ] Strong real passwords set for `USER1_*` (`fiad`) and `USER2_*` (`habi`) in `.env`.
- [ ] Persistent 64-hex `SESSION_SECRET` generated in `.env` (`chmod 600`).
- [ ] `NODE_ENV=production` and `APP_URL="https://watch.yourdomain.com"` configured.
- [ ] `npm test`, `npm run lint`, and `npm run build` succeed cleanly.
- [ ] `everframe.service` running and enabled on boot.
- [ ] Certbot HTTPS active, port `3000` closed externally by UFW.
- [ ] Verified two-device test: sign in as `fiad` and `habi`, enter **Our little corner**, test Whispers/seen/reactions, play/pause/skip/scrub/speed sync, partner-departure auto-pause, and live camera/mic.
