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

## iPhone companion

The native iOS project is in `ios/PhotoVault/PhotoVault.xcodeproj` (iOS 17+).

1. Start the Mac server with `npm start`.
2. Open the Xcode project, connect your iPhone, select it as the run destination, and run the `PhotoVault` scheme. For device installation, select your Apple development team in Signing & Capabilities if Xcode asks.
3. In the app, enter the Mac's local network address (for example `http://192.168.1.20:8787`) and the access token from `~/Pictures/PhotoVault/access-token.txt`.
4. Allow local network access and full Photos access. The app uploads originals over Wi-Fi only, stores the token in Keychain, and does not delete anything from the phone.

The app also watches for new photos while active and schedules iOS background processing. iOS decides when background work runs; it cannot guarantee an upload immediately on arriving home. Open the app to start or resume a backup. The Mac server currently uses HTTP, so only use it on a trusted home network and do not expose or port-forward it to the internet.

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
