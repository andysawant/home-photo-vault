# Home Photo Vault

A small, self-hosted photo library for a Mac. The first version stores original photos and videos on disk, tracks them in SQLite, and offers a browser library with an “On this day” view.

## Run on macOS

Requires Node.js 22.5 or newer.

```sh
npm start
```

Open [http://localhost:8787](http://localhost:8787). The default library is `~/Pictures/PhotoVault`; the server creates an access token at `~/Pictures/PhotoVault/access-token.txt`. Paste that token into the library page.

To access it from another device on your home Wi-Fi, use the Mac’s local network name or IP address, for example `http://macbook.local:8787`. The server binds to all network interfaces by default. Keep it on a trusted network and do not forward the port from your router. This initial version uses HTTP, so it is not suitable for untrusted networks or internet access.

Configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PHOTO_VAULT_PORT` | `8787` | HTTP port |
| `PHOTO_VAULT_HOST` | `0.0.0.0` | Bind address |
| `PHOTO_VAULT_DATA_DIR` | `~/Pictures/PhotoVault` | Originals, SQLite database, and access token |
| `PHOTO_VAULT_TOKEN` | generated on first run | Override the access token |

## Current functionality

- Upload images and videos through the browser.
- Preserve original file bytes, deduplicate identical uploads, and store photo dates.
- Browse the newest 100 items and view “On this day” matches from previous years.
- Keep media on the Mac; the app never deletes files from a phone.

Automatic iPhone background backup is not included in this initial version. iOS requires a native companion app and may defer background work; it cannot guarantee an upload at the exact moment Wi-Fi becomes available. The authenticated upload API is ready for that companion.

## API

- `GET /api/health` — unauthenticated health check.
- `GET /api/photos?limit=100` — list photos.
- `GET /api/highlights?day=MM-DD` — matching items from earlier years.
- `POST /api/upload` — raw photo/video bytes; requires `Authorization: Bearer <token>`, a supported `Content-Type`, `X-Photo-Filename` (URL encoded), and `X-Photo-Taken-At` (ISO date).
- `GET /media/<id>` — stream an original; requires the bearer token.

## Development

```sh
npm test
```
