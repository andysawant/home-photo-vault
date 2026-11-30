import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { createVault } from "../server.mjs";

const fixtures = [];

async function waitFor(callback, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("Timed out waiting for the expected state");
}

async function startVault() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "home-photo-vault-"));
  const vault = await createVault({ dataDir, token: "test-access-token" });
  await new Promise((resolve) => vault.server.listen(0, "127.0.0.1", resolve));
  const { port } = vault.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const fixture = { baseUrl, dataDir, vault };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ dataDir, vault }) => {
    await vault.close();
    await rm(dataDir, { recursive: true, force: true });
  }));
});

test("health is public while library data requires the access token", async () => {
  const { baseUrl } = await startVault();
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "home-photo-vault" });

  const photos = await fetch(`${baseUrl}/api/photos`);
  assert.equal(photos.status, 401);
});

test("upload stores originals, returns library items, and deduplicates content", async () => {
  const { baseUrl, dataDir } = await startVault();
  const body = Buffer.from("sample image bytes");
  const headers = {
    Authorization: "Bearer test-access-token",
    "Content-Type": "image/jpeg",
    "X-Photo-Filename": encodeURIComponent("family photo.jpg"),
    "X-Photo-Taken-At": "2022-11-30T10:00:00.000Z",
  };
  const first = await fetch(`${baseUrl}/api/upload`, { method: "POST", headers, body });
  assert.equal(first.status, 201);
  const firstResult = await first.json();
  assert.equal(firstResult.duplicate, false);

  const duplicate = await fetch(`${baseUrl}/api/upload`, { method: "POST", headers, body });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { id: firstResult.id, duplicate: true });

  const libraryResponse = await fetch(`${baseUrl}/api/photos`, {
    headers: { Authorization: "Bearer test-access-token" },
  });
  const { photos } = await libraryResponse.json();
  assert.equal(photos.length, 1);
  assert.equal(photos[0].filename, "family photo.jpg");
  assert.equal(photos[0].takenAt, "2022-11-30T10:00:00.000Z");

  const mediaResponse = await fetch(`${baseUrl}/media/${firstResult.id}`, {
    headers: { Authorization: "Bearer test-access-token" },
  });
  assert.equal(mediaResponse.status, 200);
  assert.deepEqual(Buffer.from(await mediaResponse.arrayBuffer()), body);

  const [storedFile] = await readdir(path.join(dataDir, "originals"));
  assert.deepEqual(await readFile(path.join(dataDir, "originals", storedFile)), body);
});

test("On This Day returns matching dates from previous years", async () => {
  const { baseUrl } = await startVault();
  const upload = async (year, filename) => fetch(`${baseUrl}/api/upload`, {
    method: "POST",
    headers: {
      Authorization: "Bearer test-access-token",
      "Content-Type": "image/jpeg",
      "X-Photo-Filename": encodeURIComponent(filename),
      "X-Photo-Taken-At": `${year}-06-15T10:00:00.000Z`,
    },
    body: Buffer.from(filename),
  });
  const previousYear = new Date().getFullYear() - 1;
  assert.equal((await upload(previousYear, "last-year.jpg")).status, 201);
  assert.equal((await upload(new Date().getFullYear(), "this-year.jpg")).status, 201);

  const response = await fetch(`${baseUrl}/api/highlights?day=06-15`, {
    headers: { Authorization: "Bearer test-access-token" },
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.photos.length, 1);
  assert.equal(result.photos[0].filename, "last-year.jpg");
});

test("rejects unsupported media and invalid highlight dates", async () => {
  const { baseUrl } = await startVault();
  const headers = { Authorization: "Bearer test-access-token", "Content-Type": "text/plain" };
  const upload = await fetch(`${baseUrl}/api/upload`, { method: "POST", headers, body: "not a photo" });
  assert.equal(upload.status, 415);

  const highlights = await fetch(`${baseUrl}/api/highlights?day=99-99`, {
    headers: { Authorization: "Bearer test-access-token" },
  });
  assert.equal(highlights.status, 400);
});

test("folder indexing scans recursively, watches changes, and never copies or deletes source media", async () => {
  const { baseUrl, dataDir } = await startVault();
  const root = path.join(dataDir, "Camera Roll");
  const nested = path.join(root, "2024", "Summer");
  await mkdir(nested, { recursive: true });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r8kAAAAASUVORK5CYII=",
    "base64",
  );
  const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  const secondMp4 = Buffer.from("00000018667479706d7034320000000069736f6d6d703432", "hex");
  const firstPhoto = path.join(root, "first.png");
  const duplicatePhoto = path.join(nested, "same-image.png");
  const secondVideo = path.join(nested, "clip.mp4");
  const ignoredFile = path.join(root, "notes.txt");
  const fakePhoto = path.join(root, "not-an-image.jpg");
  await writeFile(firstPhoto, png);
  await writeFile(duplicatePhoto, png);
  await writeFile(secondVideo, mp4);
  await writeFile(ignoredFile, Buffer.from("not media"));
  await writeFile(fakePhoto, Buffer.from("also not media"));

  const headers = { Authorization: "Bearer test-access-token" };
  const addFolder = await fetch(`${baseUrl}/api/folders`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: root }),
  });
  assert.equal(addFolder.status, 202);
  const { folder } = await addFolder.json();
  assert.equal(folder.path, await realpath(root));

  const libraryHeaders = { headers };
  const initial = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, libraryHeaders);
    const { photos } = await response.json();
    return photos.length === 2 ? photos : null;
  });
  assert.ok(initial.some((photo) => photo.filename === "clip.mp4"));

  const photoId = initial.find((photo) => photo.mediaType === "image/png").id;
  const mediaResponse = await fetch(`${baseUrl}/media/${photoId}`, libraryHeaders);
  assert.deepEqual(Buffer.from(await mediaResponse.arrayBuffer()), png);
  assert.deepEqual(await readdir(path.join(dataDir, "originals")), []);

  const newVideo = path.join(nested, "later.mp4");
  await writeFile(newVideo, secondMp4);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, libraryHeaders);
    const { photos } = await response.json();
    return photos.length === 3;
  });

  await unlink(firstPhoto);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, libraryHeaders);
    const { photos } = await response.json();
    return photos.length === 3 && photos.some((photo) => photo.id === photoId);
  });
  await unlink(duplicatePhoto);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, libraryHeaders);
    const { photos } = await response.json();
    return photos.length === 2 && !photos.some((photo) => photo.id === photoId);
  });
  assert.deepEqual(await readFile(newVideo), secondMp4);

  const removeFolder = await fetch(`${baseUrl}/api/folders/${folder.id}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(removeFolder.status, 200);
  const afterRemove = await fetch(`${baseUrl}/api/photos`, libraryHeaders);
  assert.deepEqual((await afterRemove.json()).photos, []);
  assert.deepEqual(await readFile(secondVideo), mp4);
  assert.deepEqual(await readFile(newVideo), secondMp4);
});

test("removes indexed entries when a watched root folder disappears", async () => {
  const { baseUrl, dataDir } = await startVault();
  const root = path.join(dataDir, "Removable Photos");
  await mkdir(root, { recursive: true });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r8kAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(path.join(root, "photo.png"), png);
  const headers = { Authorization: "Bearer test-access-token" };
  const added = await fetch(`${baseUrl}/api/folders`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: root }),
  });
  assert.equal(added.status, 202);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, { headers });
    return (await response.json()).photos.length === 1;
  });

  await rm(root, { recursive: true });
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/photos`, { headers });
    return (await response.json()).photos.length === 0;
  });
});
