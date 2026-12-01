<div align="center">

<img src="client/assets/logo.png" alt="BeatCollab" width="96" />

# BeatCollab

**One beat. 60 seconds. No peeking.**

A real-time multiplayer browser game where 1–8 friends jump on the same beat simultaneously, write and record their own verse blind in 60 seconds, and hear the full combined song drop together at the end.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.x-000000?style=flat-square&logo=express&logoColor=white)](https://expressjs.com/)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-4.x-010101?style=flat-square&logo=socket.io&logoColor=white)](https://socket.io/)
[![Web Audio API](https://img.shields.io/badge/Web%20Audio-MediaRecorder-4f46e5?style=flat-square)](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API)
[![JWT](https://img.shields.io/badge/Auth-JWT-d63aff?style=flat-square&logo=jsonwebtokens&logoColor=white)](https://jwt.io/)

</div>

---

## How It Works

```mermaid
flowchart LR
    A[Create / Join Room] --> B[Pick or Upload Beat]
    B --> C[60s Blind Recording]
    C --> D[Auto-Upload Verses]
    D --> E[Combined Song Drop]
    E --> F[Vote & Export Track]
```

1. **Create or join a room** — Pick a username (guest JWT auth, no account required) and share the room code with up to 8 friends.
2. **Choose the beat** — Select a built-in style (`hiphop`, `trap`, `lofi`) or upload your own custom beat (`mp3`, `wav`, `ogg`, `webm`, `m4a`).
3. **Record blind for 60 seconds** — Everyone records their verse in the browser over their own cut of the beat using the Web Audio API and `MediaRecorder`. Nobody can hear anyone else.
4. **The drop** — When the timer ends (or everyone submits), all verses come together into one track. Listen back live, vote on your favorites, chat in the room, and export the final track.

---

## Features

- **Real-Time Multiplayer Rooms** — Supports 1–8 players per room with live lobby state, room codes, automatic host reassignment on disconnect, and an 8-second reconnect grace period across page transitions.
- **Built-In & Custom Beats** — Choose from `hiphop`, `trap`, or `lofi`, or upload a custom audio file (up to 50 MB) validated by MIME type and extension.
- **In-Browser Audio Recording** — Captures vocals directly in the browser via `MediaRecorder` + Web Audio API with zero plugins.
- **Blind 60-Second Rounds** — Server-authoritative countdown timer and submission tracking keep every player synced without spoiling other verses.
- **Combined Playback, Voting & Export** — Review all verses together on the results screen, cast live votes, and share rendered `webm`/`mp4` exports across the room.
- **Live Room Chat** — Scoped per-room real-time chat with message length sanitization.
- **Guest JWT Authentication** — Instant username sign-in with signed 7-day JWTs protecting both REST uploads and Socket.IO handshakes.
- **Automatic Storage Cleanup** — Background janitor runs every 30 minutes to remove uploaded recordings and exports older than 2 hours.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Backend** | Node.js, Express 4, Socket.IO 4 |
| **Auth & Security** | JSON Web Tokens (`jsonwebtoken`), CORS allowlist, path & filename sanitization |
| **File Uploads** | Multer (`uuid`-named uploads, MIME/extension validation, size caps) |
| **Frontend** | Vanilla HTML, CSS, JavaScript, Web Audio API, `MediaRecorder`, Service Worker |

---

## Project Structure

```text
beatcollab/
├── client/
│   ├── assets/             # Logo & media assets
│   ├── css/
│   │   └── style.css       # Global UI & layout styles
│   ├── js/
│   │   ├── auth.js         # Guest JWT auth & token helpers
│   │   ├── config.js       # Client API / socket configuration
│   │   ├── lobby.js        # Room creation, joining & beat selection
│   │   ├── game.js         # 60s recording round, Web Audio & MediaRecorder
│   │   ├── results.js      # Combined playback, voting & track export
│   │   ├── chat-panel.js   # Real-time room chat UI
│   │   └── adshield.js     # Client-side adblock notice helper
│   ├── index.html          # Landing & guest login
│   ├── lobby.html          # Room lobby
│   ├── game.html           # Recording studio
│   ├── results.html        # Final song playback, voting & export
│   ├── privacy.html
│   ├── terms.html
│   └── sw.js               # Service worker
└── server/
    ├── index.js            # Express server, static hosting & Socket.IO events
    ├── gameManager.js      # In-memory room, round, timer, submission & vote manager
    ├── routes/
    │   ├── auth.js         # POST /api/auth/guest, GET /api/auth/me
    │   └── audio.js        # Audio, custom beat & export upload endpoints
    ├── .env.example        # Environment variable template
    └── package.json
```

---

## Getting Started

### Prerequisites

- **Node.js** `18+` and **npm**
- A modern browser with microphone access (`MediaRecorder` + Web Audio API)

### 1. Clone the repository

```bash
git clone https://github.com/5H7J/beatcollab.git
cd beatcollab/server
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Copy the example config and set your own values:

```bash
cp .env.example .env
```

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `PORT` | No | `3000` | Port the Express + Socket.IO server listens on |
| `JWT_SECRET` | **Yes** (prod) | `beatcollab-secret-2024` | Secret key used to sign and verify guest JWTs |
| `ALLOWED_ORIGIN` | No | `*` | Comma-separated list of allowed CORS origins (e.g. `https://yourdomain.com`) |

### 4. Run the server

```bash
# Production
npm start

# Development (auto-restart with nodemon)
npm run dev
```

Open `http://localhost:3000` in your browser (the server serves `client/` statically alongside the API and Socket.IO).

> **Note:** Browsers require `localhost` or **HTTPS** to grant microphone permissions for `MediaRecorder`.

---

## API & Socket.IO Reference

<details>
<summary><strong>REST Endpoints</strong></summary>

| Method | Endpoint | Auth | Description |
| :--- | :--- | :---: | :--- |
| `POST` | `/api/auth/guest` | Public | Create a guest session (`username`: 3–20 alphanumeric/`_` chars) and return a JWT |
| `GET` | `/api/auth/me` | Bearer JWT | Verify token and return the current user |
| `POST` | `/api/audio/upload` | Bearer JWT | Upload a recorded verse (`audio` field, max 50 MB) |
| `POST` | `/api/audio/upload-beat` | Bearer JWT | Upload a custom room beat (`beat` field, max 50 MB) |
| `POST` | `/api/audio/upload-export` | Bearer JWT | Upload a rendered song export (`export` field, `webm`/`mp4`, max 200 MB) |

</details>

<details>
<summary><strong>Socket.IO Events</strong></summary>

All Socket.IO connections require a valid JWT passed via `socket.handshake.auth.token`.

**Client -> Server**
- `create-room` — Create a new room with a built-in or custom beat
- `join-room` — Join or rejoin an existing room by code
- `leave-room` — Leave the current room cleanly
- `start-round` — Host starts the 60-second recording round
- `submit-recording` — Submit an uploaded verse URL
- `vote` — Cast a vote on a submission during results
- `set-export-status` — Broadcast export progress (`pending`, `processing`, `ready`, `failed`)
- `chat-message` — Send a chat message (max 200 chars) to room members

**Server -> Client**
- `room-created`, `room-joined`, `player-joined`, `player-left`
- `round-started`, `player-submitted`
- `export-status`
- `chat-message`
- `error`

</details>

---

## License

Built by [@5H7J](https://github.com/5H7J).
