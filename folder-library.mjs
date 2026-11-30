import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import chokidar from "chokidar";
import exifr from "exifr";
import { fileTypeFromFile } from "file-type";

const MEDIA_EXTENSIONS = new Set([
  ".avif", ".heic", ".heif", ".jpeg", ".jpg", ".png", ".webp", ".m4v", ".mov", ".mp4",
]);
const ACCEPTED_MEDIA_TYPES = new Set([
  "image/avif", "image/heic", "image/heif", "image/jpeg", "image/png", "image/webp",
  "video/mp4", "video/quicktime", "video/x-m4v",
]);

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function expandHome(input) {
  if (input === "~") return os.homedir();
  if (input.startsWith(`~${path.sep}`)) return path.join(os.homedir(), input.slice(2));
  return input;
}

function folderDto(row) {
  return {
    id: row.id,
    path: row.path,
    addedAt: row.added_at,
    status: row.scan_status,
    lastScannedAt: row.last_scanned_at,
    error: row.last_error,
  };
}

export class FolderLibrary {
  constructor({ db, originalsDir }) {
    this.db = db;
    this.originalsDir = originalsDir;
    this.watchers = new Map();
    this.scans = new Map();
    this.eventTimers = new Map();
    this.folderStatement = db.prepare("SELECT * FROM watched_folders WHERE id = ?");
  }

  async start() {
    const folders = this.db.prepare("SELECT * FROM watched_folders ORDER BY added_at").all();
    for (const folder of folders) {
      try {
        await this.watchFolder(folder.id, folder.path);
        this.scanFolder(folder.id).catch((error) => {
          console.error(`Folder scan failed for ${folder.path}:`, error);
        });
      } catch (error) {
        if (error.code === "ENOENT") this.removeAllSources(folder.id);
        this.setFolderStatus(folder.id, "error", error.message);
      }
    }
  }

  listFolders() {
    return this.db.prepare("SELECT * FROM watched_folders ORDER BY added_at").all().map(folderDto);
  }

  async addFolder(inputPath) {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new FolderError("Enter a folder path.");
    }

    let canonicalPath;
    try {
      canonicalPath = await realpath(path.resolve(expandHome(inputPath.trim())));
    } catch (error) {
      if (error.code === "ENOENT") throw new FolderError("That folder does not exist.");
      throw error;
    }
    const directoryInfo = await stat(canonicalPath);
    if (!directoryInfo.isDirectory()) throw new FolderError("The selected path is not a folder.");

    const existingFolders = this.db.prepare("SELECT path FROM watched_folders").all();
    const overlap = existingFolders.find(({ path: existing }) =>
      isWithin(existing, canonicalPath) || isWithin(canonicalPath, existing),
    );
    if (overlap) {
      throw new FolderError("This folder overlaps a folder that is already in your library.");
    }

    const id = randomUUID();
    this.db.prepare(
      "INSERT INTO watched_folders (id, path, added_at, scan_status) VALUES (?, ?, ?, 'starting')",
    ).run(id, canonicalPath, new Date().toISOString());
    try {
      await this.watchFolder(id, canonicalPath);
    } catch (error) {
      this.db.prepare("DELETE FROM watched_folders WHERE id = ?").run(id);
      throw error;
    }
    this.scanFolder(id).catch((error) => {
      console.error(`Folder scan failed for ${canonicalPath}:`, error);
    });
    return folderDto(this.folderStatement.get(id));
  }

  async removeFolder(id) {
    const folder = this.folderStatement.get(id);
    if (!folder) return false;
    await this.scans.get(id)?.catch(() => {});
    const watcher = this.watchers.get(id);
    this.watchers.delete(id);
    if (watcher) await watcher.close();

    const timerPrefix = `${id}\0`;
    for (const [key, timer] of this.eventTimers) {
      if (key.startsWith(timerPrefix)) {
        clearTimeout(timer);
        this.eventTimers.delete(key);
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const affected = this.db.prepare(
        "SELECT DISTINCT photo_id FROM photo_sources WHERE folder_id = ?",
      ).all(id).map((row) => row.photo_id);
      this.db.prepare("DELETE FROM watched_folders WHERE id = ?").run(id);
      for (const photoId of affected) this.removeOrphanedExternalPhoto(photoId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return true;
  }

  async rescanFolder(id) {
    const folder = this.folderStatement.get(id);
    if (!folder) throw new FolderError("Folder not found.");
    return this.scanFolder(id);
  }

  async close() {
    for (const timer of this.eventTimers.values()) clearTimeout(timer);
    this.eventTimers.clear();
    await Promise.all([...this.watchers.values()].map((watcher) => watcher.close()));
    this.watchers.clear();
    await Promise.allSettled(this.scans.values());
  }

  async watchFolder(id, folderPath) {
    if (this.watchers.has(id)) return;
    const watcher = chokidar.watch(folderPath, {
      awaitWriteFinish: { stabilityThreshold: 700, pollInterval: 100 },
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false,
    });
    this.watchers.set(id, watcher);
    watcher.on("add", (filePath) => this.queueFileEvent(id, filePath, "add"));
    watcher.on("change", (filePath) => this.queueFileEvent(id, filePath, "change"));
    watcher.on("unlink", (filePath) => this.queueFileEvent(id, filePath, "unlink"));
    watcher.on("unlinkDir", () => this.queueFolderScan(id));
    watcher.on("error", (error) => {
      console.error(`Folder watcher failed for ${folderPath}:`, error);
      this.setFolderStatus(id, "error", error.message);
    });
    await new Promise((resolve, reject) => {
      watcher.once("ready", resolve);
      watcher.once("error", reject);
    });
  }

  queueFileEvent(folderId, filePath, event) {
    const key = `${folderId}\0${filePath}`;
    const previous = this.eventTimers.get(key);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.eventTimers.delete(key);
      const work = event === "unlink"
        ? this.removeSource(folderId, filePath)
        : this.ingestFile(folderId, filePath, new Date().toISOString(), true);
      work.catch((error) => {
        const folder = this.folderStatement.get(folderId);
        console.error(`Could not index ${filePath}:`, error);
        if (folder) this.setFolderStatus(folderId, "error", error.message);
      });
    }, 250);
    timer.unref();
    this.eventTimers.set(key, timer);
  }

  queueFolderScan(folderId) {
    const key = `${folderId}\0<scan>`;
    const previous = this.eventTimers.get(key);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.eventTimers.delete(key);
      this.scanFolder(folderId).catch((error) => {
        if (error.code !== "ENOENT" && this.folderStatement.get(folderId)) {
          console.error("Folder rescan failed after a directory change:", error);
        }
      });
    }, 250);
    timer.unref();
    this.eventTimers.set(key, timer);
  }

  async scanFolder(id) {
    const existingScan = this.scans.get(id);
    if (existingScan) return existingScan;
    const scan = this.runFolderScan(id);
    this.scans.set(id, scan);
    try {
      return await scan;
    } finally {
      if (this.scans.get(id) === scan) this.scans.delete(id);
    }
  }

  async runFolderScan(id) {
    const folder = this.folderStatement.get(id);
    if (!folder) throw new FolderError("Folder not found.");
    const scanStartedAt = new Date().toISOString();
    this.setFolderStatus(id, "scanning", null);
    let indexed = 0;
    try {
      await this.walkFolder(id, folder.path, folder.path, scanStartedAt, () => indexed++);
      this.removeStaleSources(id, scanStartedAt);
      this.db.prepare(
        "UPDATE watched_folders SET scan_status = 'ready', last_scanned_at = ?, last_error = NULL WHERE id = ?",
      ).run(new Date().toISOString(), id);
      return { indexed };
    } catch (error) {
      if (error.code === "ENOENT") {
        const rootExists = await stat(folder.path).then(
          (info) => info.isDirectory(),
          (statError) => {
            if (statError.code === "ENOENT") return false;
            throw statError;
          },
        );
        if (rootExists) this.removeStaleSources(id, scanStartedAt);
        else this.removeAllSources(id);
      }
      this.setFolderStatus(id, "error", error.message);
      throw error;
    }
  }

  async walkFolder(id, rootPath, currentPath, scanStartedAt, onIndexed) {
    const entries = await readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await this.walkFolder(id, rootPath, entryPath, scanStartedAt, onIndexed);
      } else if (entry.isFile() && MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        await this.ingestFile(id, entryPath, scanStartedAt);
        onIndexed();
      }
    }
  }

  async ingestFile(folderId, filePath, lastSeenAt, force = false) {
    const folder = this.folderStatement.get(folderId);
    if (!folder) return;
    let canonicalPath;
    let fileInfo;
    try {
      const linkInfo = await lstat(filePath);
      if (!linkInfo.isFile()) return;
      canonicalPath = await realpath(filePath);
      if (!isWithin(folder.path, canonicalPath)) return;
      fileInfo = await stat(canonicalPath);
    } catch (error) {
      if (error.code === "ENOENT") return this.removeSource(folderId, filePath);
      throw error;
    }

    if (!MEDIA_EXTENSIONS.has(path.extname(canonicalPath).toLowerCase())) {
      await this.removeSource(folderId, canonicalPath);
      return;
    }

    const existingSource = this.db.prepare(
      "SELECT photo_id, file_size, mtime_ms FROM photo_sources WHERE source_path = ?",
    ).get(canonicalPath);
    if (!force && existingSource && existingSource.file_size === fileInfo.size && existingSource.mtime_ms === fileInfo.mtimeMs) {
      this.db.prepare("UPDATE photo_sources SET last_seen_at = ? WHERE source_path = ?")
        .run(lastSeenAt, canonicalPath);
      return;
    }

    const detectedType = await fileTypeFromFile(canonicalPath);
    if (!detectedType || !ACCEPTED_MEDIA_TYPES.has(detectedType.mime)) {
      await this.removeSource(folderId, canonicalPath);
      return;
    }
    const mediaType = detectedType.mime;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(canonicalPath)) hash.update(chunk);
    const sha256 = hash.digest("hex");
    const takenAt = await readTakenAt(canonicalPath, fileInfo.mtime, mediaType);
    const filename = path.basename(canonicalPath);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      let photo = this.db.prepare("SELECT id FROM photos WHERE sha256 = ?").get(sha256);
      if (!photo) {
        const photoId = randomUUID();
        this.db.prepare(
          "INSERT INTO photos (id, filename, media_type, taken_at, uploaded_at, sha256, bytes, storage_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          photoId,
          filename,
          mediaType,
          takenAt.toISOString(),
          new Date().toISOString(),
          sha256,
          fileInfo.size,
          `external-${photoId}`,
        );
        photo = { id: photoId };
      }
      const previous = existingSource?.photo_id;
      this.db.prepare(
        `INSERT INTO photo_sources (source_path, folder_id, photo_id, file_size, mtime_ms, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_path) DO UPDATE SET
           folder_id = excluded.folder_id,
           photo_id = excluded.photo_id,
           file_size = excluded.file_size,
           mtime_ms = excluded.mtime_ms,
           last_seen_at = excluded.last_seen_at`,
      ).run(canonicalPath, folderId, photo.id, fileInfo.size, fileInfo.mtimeMs, lastSeenAt);
      if (previous && previous !== photo.id) this.removeOrphanedExternalPhoto(previous);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async removeSource(folderId, filePath) {
    let canonicalPath = path.resolve(filePath);
    try {
      canonicalPath = await realpath(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const source = this.db.prepare(
      "SELECT photo_id FROM photo_sources WHERE source_path = ? AND folder_id = ?",
    ).get(canonicalPath, folderId);
    if (!source) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM photo_sources WHERE source_path = ? AND folder_id = ?")
        .run(canonicalPath, folderId);
      this.removeOrphanedExternalPhoto(source.photo_id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  removeStaleSources(folderId, scanStartedAt) {
    const stale = this.db.prepare(
      "SELECT source_path, photo_id FROM photo_sources WHERE folder_id = ? AND last_seen_at < ?",
    ).all(folderId, scanStartedAt);
    if (stale.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "DELETE FROM photo_sources WHERE folder_id = ? AND last_seen_at < ?",
      ).run(folderId, scanStartedAt);
      for (const source of stale) this.removeOrphanedExternalPhoto(source.photo_id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  removeAllSources(folderId) {
    const sources = this.db.prepare(
      "SELECT DISTINCT photo_id FROM photo_sources WHERE folder_id = ?",
    ).all(folderId);
    if (sources.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM photo_sources WHERE folder_id = ?").run(folderId);
      for (const source of sources) this.removeOrphanedExternalPhoto(source.photo_id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  removeOrphanedExternalPhoto(photoId) {
    const photo = this.db.prepare("SELECT storage_name FROM photos WHERE id = ?").get(photoId);
    if (!photo || !photo.storage_name.startsWith("external-")) return;
    const reference = this.db.prepare("SELECT 1 FROM photo_sources WHERE photo_id = ? LIMIT 1").get(photoId);
    if (!reference) this.db.prepare("DELETE FROM photos WHERE id = ?").run(photoId);
  }

  setFolderStatus(id, status, error) {
    this.db.prepare("UPDATE watched_folders SET scan_status = ?, last_error = ? WHERE id = ?")
      .run(status, error, id);
  }
}

async function readTakenAt(filePath, fallbackDate, mediaType) {
  if (!["image/avif", "image/heic", "image/heif", "image/jpeg"].includes(mediaType)) return fallbackDate;
  try {
    const metadata = await exifr.parse(filePath, {
      pick: ["DateTimeOriginal", "CreateDate", "MediaCreateDate", "TrackCreateDate"],
    });
    for (const value of [
      metadata?.DateTimeOriginal,
      metadata?.CreateDate,
      metadata?.MediaCreateDate,
      metadata?.TrackCreateDate,
    ]) {
      const date = value instanceof Date ? value : new Date(value);
      if (value && Number.isFinite(date.getTime())) return date;
    }
  } catch (error) {
    console.warn(`Could not read capture date from ${filePath}: ${error.message}`);
  }
  return fallbackDate;
}

export class FolderError extends Error {}
