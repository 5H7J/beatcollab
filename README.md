<p align="center">
  <img src="client/assets/logo.png" alt="BeatCollab logo" width="96" height="96" />
</p>

<h1 align="center">BeatCollab</h1>

<p align="center"><strong>One beat. Sixty seconds. No peeking.</strong></p>

<p align="center">
  A browser-based multiplayer rap game where friends write and record one collaborative track, then hear it drop together.
</p>

---

## What it is

BeatCollab is a real-time party game for rappers, singers, and anyone who wants to make a song with friends. Everyone gets a part of the same beat, records privately in the browser, and waits for the full collaboration to drop. No installs, no accounts, no production software.

## Features

- **1–8 player rooms** with a shareable six-character code
- **Guest stage names** — jump in without creating an account
- **Built-in Hip-Hop, Trap, and Lo-Fi beats**, plus custom beat uploads
- **Server-authoritative round clock** so every player records on the same timeline
- **Rotating verse and chorus roles** across rounds
- **In-browser recording** with microphone input and a live level meter
- **Automatic final mix** that places every take in its correct slot
- **Voting and a live leaderboard** after each round
- **Next round without rebuilding the room**
- **Room chat** for quick coordination while the beat runs

## Screenshots

Captured from a live five-player room (`Q6TRPR`, Trap at 140 BPM) running the real server: lobby, shared recording clock, browser-rendered final mix, votes, and the leaderboard.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/landing.png" alt="BeatCollab landing page" /></td>
    <td width="50%"><img src="docs/screenshots/lobby.png" alt="BeatCollab waiting room with five players" /></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/live-round.png" alt="Recording a verse on the shared round clock" /></td>
    <td><img src="docs/screenshots/results-host.png" alt="Results page with the final mix, winner, and leaderboard" /></td>
  </tr>
</table>

[See the full screenshot gallery →](https://5h7j.github.io/beatcollab/)

## How it works

1. **Create or join** — pick a stage name, choose a beat, and share the room code.
2. **Record** — everyone gets their own verse or chorus slot and records at the same time.
3. **Mix** — when the clock runs out or everyone submits, the takes are arranged into one track.
4. **Vote** — listen to the submissions and vote for your favorite.
5. **Run it back** — the host starts the next round and the roles rotate.

## Tech stack

| Layer | Technology |
| --- | --- |
| Client | Vanilla HTML, CSS, and JavaScript |
| Audio | Web Audio API, MediaRecorder, OfflineAudioContext |
| Server | Node.js, Express, Socket.io |
| Auth | Guest sessions with JSON Web Tokens |
| State | In-memory rooms and scores |
| Storage | Local runtime uploads |

No framework and no build step. The Express server serves the static client and the Socket.io API from the same process.

## Quick start

**Prerequisites:** Node.js 18 or newer, npm, and a modern browser.

```bash
git clone https://github.com/5H7J/beatcollab.git
cd beatcollab/server
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000).

Microphone access requires a secure context: use `localhost` during development or HTTPS in production. To test with two players on one machine, use two browser profiles, one normal window plus one private window, or two different browsers.

## Environment variables

Copy `server/.env.example` to `server/.env` and adjust the values for your environment.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port for the HTTP server and Socket.io |
| `JWT_SECRET` | Development fallback | Secret used to sign guest tokens. Set a long random value in production. |
| `ALLOWED_ORIGIN` | `*` | Comma-separated list of allowed browser origins |

## Project structure

```text
beatcollab/
├── client/
│   ├── assets/
│   │   ├── logo.png
│   │   └── microfon.jpeg
│   ├── css/
│   │   └── style.css
│   ├── js/
│   │   ├── auth.js
│   │   ├── beat-engine.js
│   │   ├── chat-panel.js
│   │   ├── config.js
│   │   ├── game.js
│   │   ├── lobby.js
│   │   └── results.js
│   ├── index.html
│   ├── lobby.html
│   ├── game.html
│   ├── results.html
│   ├── privacy.html
│   └── terms.html
├── server/
│   ├── routes/
│   │   ├── audio.js
│   │   └── auth.js
│   ├── .env.example
│   ├── gameManager.js
│   ├── index.js
│   ├── package.json
│   └── package-lock.json
├── .gitignore
└── README.md
```

`server/uploads/` is created automatically at startup and holds runtime audio files. It is intentionally excluded from git.

## Architecture

The server owns the game. Rooms, players, roles, round timers, submissions, votes, and scores live in memory inside `server/gameManager.js`. Socket events are authenticated with the guest JWT, and the server enforces who can start a round, submit a recording, vote, or update the export state.

A round moves through three phases:

- **Lobby** — players gather, the beat is selected, and the host starts the round.
- **Recording** — the server assigns every player a slot and starts the shared clock. Players record and upload their take; nobody hears the other parts yet.
- **Results** — the server finalizes the round, clients build the final mix in the browser with the Web Audio API, and players vote on the submissions. The host can start the next round from the same room.

The host can export the final mix as a WebM file. The client renders the audio and cover art, uploads the file, and shares the download state with the room.

Because rooms and scores are in memory, a server restart clears active rooms. Uploaded files remain on disk until the server's cleanup task removes old or orphaned files.

## Scripts

Run these from the `server/` directory.

| Command | Description |
| --- | --- |
| `npm start` | Start the Express and Socket.io server |
| `npm run dev` | Start with nodemon for development |

## Deployment

BeatCollab runs as a single Node.js service:

- Express serves the static client from `client/`.
- The same process exposes the API and Socket.io.
- Set `PORT`, `JWT_SECRET`, and `ALLOWED_ORIGIN` in the deployment environment.
- Use HTTPS so browsers allow microphone access.
- Make sure `server/uploads/` is writable. It is runtime data and should not be checked into git.
- Keep the service on a single instance, or add a shared Socket.io adapter and sticky sessions, because room state is held in memory.
- Restarting the server clears rooms and scores. Persistent storage would be needed to keep them across restarts.
