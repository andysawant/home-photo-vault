import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline, Transform } from "node:stream";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { FolderError, FolderLibrary } from "./folder-library.mjs";
import { createLicenseClient, LicenseClientError } from "./license-client.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const pipelineAsync = promisify(pipeline);
const execFileAsync = promisify(execFile);

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const ACCEPTED_TYPES = new Set([
  "image/avif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/quicktime",
  "video/x-m4v",
]);
const MIME_EXTENSIONS = new Map([
  ["image/avif", ".avif"],
  ["image/heic", ".heic"],
  ["image/heif", ".heif"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["video/mp4", ".mp4"],
  ["video/quicktime", ".mov"],
  ["video/x-m4v", ".m4v"],
]);

function json(res, status, value) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

function safeFilename(value, mimeType) {
  let name = String(value ?? "upload").replaceAll("\\", "/").split("/").at(-1);
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
  if (!name || name === "." || name === "..") name = "upload";
  const ext = path.extname(name).toLowerCase();
  return ext && /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : MIME_EXTENSIONS.get(mimeType);
}

function hasValidToken(req, token) {
  const value = req.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(value.slice(7));
  const expected = Buffer.from(token);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function isLoopbackAddress(address) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

async function loadOrCreateToken(tokenPath, providedToken) {
  if (providedToken) return providedToken;
  try {
    return (await readFile(tokenPath, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const token = randomBytes(32).toString("hex");
    await writeFile(tokenPath, `${token}\n`, { mode: 0o600, flag: "wx" });
    return token;
  }
}

function photoDto(row) {
  return {
    id: row.id,
    filename: row.filename,
    mediaType: row.media_type,
    takenAt: row.taken_at,
    uploadedAt: row.uploaded_at,
    bytes: row.bytes,
  };
}

async function readJsonBody(req, maxBytes = 16 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      req.resume();
      throw new FolderError("Request body is too large.");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new FolderError("Request body must be valid JSON.");
  }
}

export async function createVault({
  dataDir = path.join(homedir(), "Pictures", "PhotoVault"),
  token: providedToken,
  licensing = {},
} = {}) {
  const originalsDir = path.join(dataDir, "originals");
  const tempDir = path.join(dataDir, "incoming");
  const tokenPath = path.join(dataDir, "access-token.txt");
  await mkdir(originalsDir, { recursive: true, mode: 0o700 });
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const token = await loadOrCreateToken(tokenPath, providedToken);
  const licenseRequired = licensing.required
    ?? (process.env.PHOTO_VAULT_LICENSE_REQUIRED === undefined
      ? process.env.NODE_ENV === "production"
      : process.env.PHOTO_VAULT_LICENSE_REQUIRED === "true");
  const licenseClient = await createLicenseClient({
    dataDir,
    required: licenseRequired,
    serviceUrl: licensing.serviceUrl ?? process.env.PHOTO_VAULT_LICENSE_SERVICE_URL,
    publicKey: licensing.publicKey ?? process.env.PHOTO_VAULT_LICENSE_PUBLIC_KEY,
    machineId: licensing.machineId,
  });

  const db = new DatabaseSync(path.join(dataDir, "library.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      taken_at TEXT NOT NULL,
      uploaded_at TEXT NOT NULL,
      sha256 TEXT NOT NULL UNIQUE,
      bytes INTEGER NOT NULL,
      storage_name TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS photos_taken_at_idx ON photos(taken_at DESC);
    CREATE TABLE IF NOT EXISTS watched_folders (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      added_at TEXT NOT NULL,
      scan_status TEXT NOT NULL DEFAULT 'starting',
      last_scanned_at TEXT,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS photo_sources (
      source_path TEXT PRIMARY KEY,
      folder_id TEXT NOT NULL REFERENCES watched_folders(id) ON DELETE CASCADE,
      photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      file_size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS photo_sources_photo_id_idx ON photo_sources(photo_id);
  `);
  const folderLibrary = new FolderLibrary({ db, originalsDir });
  await folderLibrary.start();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const staticFiles = new Map([
        ["/", ["index.html", "text/html; charset=utf-8"]],
        ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
        ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
      ]);
      if (req.method === "GET" && staticFiles.has(url.pathname)) {
        const [filename, contentType] = staticFiles.get(url.pathname);
        const body = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "public", filename));
        res.writeHead(200, {
          "Cache-Control": "no-cache",
          "Content-Length": body.length,
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(body);
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        return json(res, 200, { ok: true, service: "home-photo-vault" });
      }

      if (!hasValidToken(req, token)) {
        req.resume();
        return json(res, 401, { error: "Unauthorized" });
      }

      if (req.method === "GET" && url.pathname === "/api/license/status") {
        return json(res, 200, licenseClient.status());
      }

      if (req.method === "POST" && url.pathname === "/api/license/request-code") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        const body = await readJsonBody(req);
        return json(res, 200, await licenseClient.requestCode(body?.email));
      }

      if (req.method === "POST" && url.pathname === "/api/license/verify-code") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        const body = await readJsonBody(req);
        return json(res, 200, await licenseClient.verifyEmail(body?.email, body?.code));
      }

      if (req.method === "POST" && url.pathname === "/api/license/activate") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        req.resume();
        return json(res, 200, await licenseClient.activate());
      }

      if (req.method === "POST" && url.pathname === "/api/license/transfer") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        const body = await readJsonBody(req);
        return json(res, 200, await licenseClient.transfer(body?.fromDeviceId));
      }

      if (req.method === "POST" && url.pathname === "/api/license/checkout") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        return json(res, 200, await licenseClient.checkout());
      }

      if (req.method === "GET" && url.pathname === "/api/license/account") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        return json(res, 200, await licenseClient.account());
      }

      if (req.method === "POST" && url.pathname === "/api/license/refresh") {
        if (!licenseClient.required) return json(res, 409, { error: "Licensing is disabled in this server mode." });
        return json(res, 200, await licenseClient.refresh());
      }

      if (licenseClient.required && !licenseClient.isAllowed()) {
        return json(res, 402, { error: licenseClient.status().message, code: "license_required" });
      }

      if (req.method === "GET" && url.pathname === "/api/photos") {
        const requestedLimit = Number(url.searchParams.get("limit") ?? 60);
        const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 60;
        const rows = db.prepare("SELECT * FROM photos ORDER BY taken_at DESC, uploaded_at DESC LIMIT ?").all(limit);
        return json(res, 200, { photos: rows.map(photoDto) });
      }

      if (req.method === "GET" && url.pathname === "/api/folders") {
        return json(res, 200, { folders: folderLibrary.listFolders() });
      }

      if (req.method === "POST" && url.pathname === "/api/folders/select") {
        req.resume();
        if (process.platform !== "darwin") {
          return json(res, 501, { error: "The native folder picker is available only on macOS." });
        }
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          return json(res, 403, { error: "Open the library on the Mac to use its folder picker." });
        }
        try {
          const result = await execFileAsync("/usr/bin/osascript", [
            "-e",
            'POSIX path of (choose folder with prompt "Choose a photo folder")',
          ], { encoding: "utf8", timeout: 120_000 });
          return json(res, 200, { path: result.stdout.trim() });
        } catch (error) {
          if (error.code === 1) return json(res, 400, { error: "Folder selection was cancelled." });
          throw error;
        }
      }

      if (req.method === "POST" && url.pathname === "/api/folders") {
        let body;
        try {
          body = await readJsonBody(req);
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new FolderError("Request body must be an object.");
          }
          const folder = await folderLibrary.addFolder(body.path);
          return json(res, 202, { folder });
        } catch (error) {
          if (error instanceof FolderError) return json(res, 400, { error: error.message });
          throw error;
        }
      }

      const folderMatch = url.pathname.match(/^\/api\/folders\/([0-9a-f-]{36})$/i);
      if (folderMatch && req.method === "DELETE") {
        const removed = await folderLibrary.removeFolder(folderMatch[1]);
        return removed
          ? json(res, 200, { removed: true })
          : json(res, 404, { error: "Folder not found" });
      }

      const rescanMatch = url.pathname.match(/^\/api\/folders\/([0-9a-f-]{36})\/rescan$/i);
      if (rescanMatch && req.method === "POST") {
        if (!folderLibrary.listFolders().some((folder) => folder.id === rescanMatch[1])) {
          return json(res, 404, { error: "Folder not found" });
        }
        try {
          folderLibrary.rescanFolder(rescanMatch[1]).catch((error) => {
            console.error("Folder rescan failed:", error);
          });
          return json(res, 202, { scanning: true });
        } catch (error) {
          if (error instanceof FolderError) return json(res, 404, { error: error.message });
          throw error;
        }
      }

      if (req.method === "GET" && url.pathname === "/api/highlights") {
        const day = url.searchParams.get("day") ?? new Date().toISOString().slice(5, 10);
        if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(day)) {
          return json(res, 400, { error: "day must use MM-DD format" });
        }
        const year = String(new Date().getFullYear());
        const rows = db.prepare(
          "SELECT * FROM photos WHERE substr(taken_at, 6, 5) = ? AND substr(taken_at, 1, 4) <> ? ORDER BY taken_at DESC",
        ).all(day, year);
        return json(res, 200, { day, photos: rows.map(photoDto) });
      }

      const mediaMatch = req.method === "GET" && url.pathname.match(/^\/media\/([0-9a-f-]{36})$/i);
      if (mediaMatch) {
        const row = db.prepare("SELECT * FROM photos WHERE id = ?").get(mediaMatch[1]);
        if (!row) return json(res, 404, { error: "Photo not found" });
        const source = db.prepare(
          "SELECT source_path FROM photo_sources WHERE photo_id = ? ORDER BY source_path LIMIT 1",
        ).get(row.id);
        let filePath = source?.source_path ?? path.join(originalsDir, row.storage_name);
        let fileInfo;
        try {
          fileInfo = await stat(filePath);
        } catch (error) {
          if (error.code === "ENOENT" && source && !row.storage_name.startsWith("external-")) {
            filePath = path.join(originalsDir, row.storage_name);
            fileInfo = await stat(filePath).catch((fallbackError) => {
              if (fallbackError.code === "ENOENT") return null;
              throw fallbackError;
            });
            if (!fileInfo) return json(res, 404, { error: "Photo source is unavailable" });
          } else if (error.code === "ENOENT") {
            return json(res, 404, { error: "Photo source is unavailable" });
          }
          else throw error;
        }
        if (!fileInfo.isFile()) return json(res, 404, { error: "Photo source is unavailable" });
        res.writeHead(200, {
          "Cache-Control": "private, max-age=3600",
          "Content-Length": fileInfo.size,
          "Content-Type": row.media_type,
          "X-Content-Type-Options": "nosniff",
        });
        await pipelineAsync(createReadStream(filePath), res);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const mimeType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (!ACCEPTED_TYPES.has(mimeType)) {
          return json(res, 415, { error: "Unsupported photo or video type" });
        }
        const length = Number(req.headers["content-length"]);
        if (!Number.isSafeInteger(length) || length < 1) {
          return json(res, 411, { error: "A valid Content-Length header is required" });
        }
        if (length > MAX_UPLOAD_BYTES) {
          req.resume();
          return json(res, 413, { error: "Upload exceeds the 500 MiB limit" });
        }
        const dateHeader = req.headers["x-photo-taken-at"];
        const parsedDate = typeof dateHeader === "string" ? Date.parse(dateHeader) : NaN;
        if (!Number.isFinite(parsedDate)) {
          req.resume();
          return json(res, 400, { error: "X-Photo-Taken-At must be a valid ISO date" });
        }

        const filenameHeader = req.headers["x-photo-filename"];
        let filename = "upload";
        try {
          filename = decodeURIComponent(String(filenameHeader ?? "upload"));
        } catch {
          req.resume();
          return json(res, 400, { error: "X-Photo-Filename must be URL encoded" });
        }

        const id = randomUUID();
        const tempPath = path.join(tempDir, `${id}.upload`);
        const hash = createHash("sha256");
        let bytes = 0;
        const hashAndLimit = new Transform({
          transform(chunk, encoding, callback) {
            bytes += chunk.length;
            if (bytes > MAX_UPLOAD_BYTES) {
              const error = new Error("Upload exceeds the 500 MiB limit");
              error.statusCode = 413;
              callback(error);
              return;
            }
            hash.update(chunk);
            callback(null, chunk);
          },
        });

        try {
          await pipelineAsync(req, hashAndLimit, createWriteStream(tempPath, { flags: "wx", mode: 0o600 }));
        } catch (error) {
          await unlink(tempPath).catch(() => {});
          return json(res, error.statusCode ?? 400, { error: error.message });
        }
        if (bytes !== length) {
          await unlink(tempPath);
          return json(res, 400, { error: "Upload size did not match Content-Length" });
        }

        const sha256 = hash.digest("hex");
        const duplicate = db.prepare("SELECT id FROM photos WHERE sha256 = ?").get(sha256);
        if (duplicate) {
          await unlink(tempPath);
          return json(res, 200, { id: duplicate.id, duplicate: true });
        }

        const cleanName = path.basename(String(filename).replaceAll("\\", "/")).replace(/[\u0000-\u001f\u007f]/g, "");
        const extension = safeFilename(cleanName, mimeType);
        const storageName = `${id}${extension}`;
        const photo = {
          id,
          filename: cleanName.slice(0, 200) || `upload${extension}`,
          mediaType: mimeType,
          takenAt: new Date(parsedDate).toISOString(),
          uploadedAt: new Date().toISOString(),
          sha256,
          bytes,
          storageName,
        };
        await rename(tempPath, path.join(originalsDir, storageName));
        try {
          db.prepare(
            "INSERT INTO photos (id, filename, media_type, taken_at, uploaded_at, sha256, bytes, storage_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(photo.id, photo.filename, photo.mediaType, photo.takenAt, photo.uploadedAt, photo.sha256, photo.bytes, photo.storageName);
        } catch (error) {
          await unlink(path.join(originalsDir, storageName)).catch(() => {});
          throw error;
        }
        return json(res, 201, { id, duplicate: false });
      }

      return json(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof FolderError) return json(res, 400, { error: error.message });
      if (error instanceof LicenseClientError) {
        return json(res, error.status, { error: error.message, ...error.details });
      }
      console.error("Request failed:", error);
      if (!res.headersSent) json(res, 500, { error: "Internal server error" });
      else res.destroy(error);
    }
  });

  return {
    server,
    token,
    tokenPath,
    licenseClient,
    async close() {
      licenseClient.close();
      await folderLibrary.close();
      return new Promise((resolve, reject) => {
        server.close((error) => {
          db.close();
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

async function main() {
  const dataDir = process.env.PHOTO_VAULT_DATA_DIR ?? path.join(homedir(), "Pictures", "PhotoVault");
  const port = Number(process.env.PHOTO_VAULT_PORT ?? 8787);
  const vault = await createVault({ dataDir, token: process.env.PHOTO_VAULT_TOKEN });
  const host = process.env.PHOTO_VAULT_HOST ?? "0.0.0.0";
  vault.server.listen(port, host, () => {
    console.log(`Home Photo Vault listening on http://localhost:${port}`);
    console.log(`Data directory: ${dataDir}`);
    console.log(`Access token: ${vault.tokenPath}`);
    if (host === "0.0.0.0") {
      console.log("LAN access is enabled. Keep this on a trusted network and do not forward this port.");
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
