import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { createVault } from "../server.mjs";

const fixtures = [];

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
