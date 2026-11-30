# Home Photo Vault

A self-hosted photo library for a Mac. It indexes selected local folders without copying or moving their originals, accepts iPhone uploads, and offers a browser library with an “On this day” view.

## Run on macOS

Requires Node.js 22.5 or newer.

```sh
npm ci
npm start
```

Open [http://localhost:8787](http://localhost:8787). The default library data is `~/Pictures/PhotoVault`; the server creates an access token at `~/Pictures/PhotoVault/access-token.txt`. Paste that token into the library page.

To access it from another device on your home Wi-Fi, use the Mac’s local network name or IP address, for example `http://macbook.local:8787`. The server binds to all network interfaces by default. Keep it on a trusted network and do not forward the port from your router. The photo server uses HTTP, so it is not suitable for untrusted networks or internet access.

Configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PHOTO_VAULT_PORT` | `8787` | HTTP port |
| `PHOTO_VAULT_HOST` | `0.0.0.0` | Bind address |
| `PHOTO_VAULT_DATA_DIR` | `~/Pictures/PhotoVault` | Originals, SQLite database, and access token |
| `PHOTO_VAULT_TOKEN` | generated on first run | Override the access token |
| `PHOTO_VAULT_LICENSE_REQUIRED` | production mode only | Require an online account/device license |
| `PHOTO_VAULT_LICENSE_SERVICE_URL` | unset | HTTPS URL of the license service |
| `PHOTO_VAULT_LICENSE_PUBLIC_KEY` | unset | Ed25519 public key used to validate cached device leases |

## Photo library

- Add a folder path on the Mac; the server recursively indexes supported image/video formats in place and watches for changes.
- Removing a watched folder or source file removes only its library reference; originals remain untouched.
- Upload images and videos through the browser or iPhone companion.
- Deduplicate identical media and preserve original files.
- Browse the newest 100 items and view “On this day” matches from previous years.

The folder controls accept paths such as `~/Pictures/Family` or `/Volumes/Backup/Photos`. Unsupported files are ignored. Capture dates are read from supported photo metadata when available; other media falls back to its filesystem modification time.

## Email activation and paid device seats

The licensing flow is implemented as a separate online service in `license-service/`. It requires:

- A public HTTPS host with persistent storage for its SQLite database and signing key.
- Resend with a verified sender domain for email verification codes.
- A Stripe one-time price for one Mac seat, plus a webhook for `checkout.session.completed` and `checkout.session.async_payment_succeeded`.

Deploy `license-service/Dockerfile` behind an HTTPS reverse proxy. Set the environment values from `license-service/.env.example` in the host’s secret manager, mount persistent storage at `/var/lib/home-photo-vault-license`, and configure Stripe to send the two listed events to `https://<license-host>/api/stripe/webhook`. Resend must be authorized to send from `RESEND_FROM`. The configured Stripe Price ID must be a one-time payment for a single device seat.

The signing key is generated on first start and stored in `LICENSE_DATA_DIR`; keep that volume backed up and private. The service prints its public key at startup (also available from `/api/license-key`). Configure that public key and the service URL in the Mac server environment (see `.env.example`), and set `PHOTO_VAULT_LICENSE_REQUIRED=true`. In production, the Mac server refuses to start in licensed mode without both settings. A signed lease is checked online at startup and about daily, and remains valid offline for up to 30 days. Removing or transferring a device revokes its lease at its next successful check; offline devices stop when the cached lease expires. Each purchased seat permits one active Mac; a replacement transfer reuses a seat.

For local license-service development, run `npm ci` in `license-service/`, copy its `.env.example` to `.env`, use test-mode Stripe values and `NODE_ENV=development`, then run `node --env-file=.env server.mjs`. Keep real provider and signing credentials in the deployment secret manager, not in `.env` files committed to Git.

The repository is public by request. This means the app’s client-side license checks can be modified by anyone who builds from source; the license service protects legitimate account/seat issuance but cannot make a public, user-controlled binary tamper-proof. Do not put Stripe, Resend, or signing private keys in the repository.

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
- `GET /api/folders` — list watched folders and scan status.
- `POST /api/folders` — add a folder with JSON `{ "path": "~/Pictures/Family" }`.
- `POST /api/folders/<id>/rescan` and `DELETE /api/folders/<id>` — rescan or remove a folder reference.
- `GET /api/highlights?day=MM-DD` — matching items from earlier years.
- `POST /api/upload` — raw photo/video bytes; requires `Authorization: Bearer <token>`, a supported `Content-Type`, `X-Photo-Filename` (URL encoded), and `X-Photo-Taken-At` (ISO date).
- `GET /media/<id>` — stream an original; requires the bearer token.

## Development

```sh
npm run test:all
```

The license service has a separate environment and can be run locally with `npm run start:license`. For production, deploy `license-service/Dockerfile` behind HTTPS with a persistent `/var/lib/home-photo-vault-license` volume and configure Stripe/Resend secrets in the hosting provider.
