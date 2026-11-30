import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { createLicenseClient, LicenseClientError } from "../license-client.mjs";
import { createLicenseService } from "../license-service/server.mjs";
import { createVault } from "../server.mjs";

const fixtures = [];

async function startLicenseService() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "home-photo-vault-activation-"));
  const emails = [];
  const checkouts = [];
  const service = await createLicenseService({
    dataDir,
    config: {
      LICENSE_PUBLIC_URL: "https://licenses.example.test",
      RESEND_FROM: "Photo Vault <hello@example.test>",
      STRIPE_PRICE_ID: "price_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
    },
    mailer: { emails: { async send(message) { emails.push(message); return { error: null }; } } },
    stripeClient: {
      checkout: { sessions: { async create(options) { checkouts.push(options); return { url: "https://checkout.example.test/session" }; } } },
      webhooks: {
        constructEvent(body) { return JSON.parse(body.toString("utf8")); },
      },
    },
  });
  await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
  const { port } = service.server.address();
  fixtures.push({ dataDir, service });
  return { baseUrl: `http://127.0.0.1:${port}`, dataDir, emails, service, checkouts };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ dataDir, service }) => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }));
});

test("Mac license client stores a verified lease and enforces machine binding", async () => {
  const { baseUrl, dataDir, emails, service, checkouts } = await startLicenseService();
  const machineId = "c".repeat(64);
  const client = await createLicenseClient({
    dataDir,
    serviceUrl: baseUrl,
    publicKey: service.publicKey,
    required: true,
    machineId,
  });
  const initialStatus = client.status();
  assert.equal(initialStatus.required, true);
  assert.equal(initialStatus.active, false);

  await client.requestCode("owner@example.test");
  const code = emails[0].text.match(/\b\d{6}\b/)[0];
  await assert.rejects(
    client.verifyEmail("owner@example.test", code, "Test Mac"),
    (error) => error instanceof LicenseClientError && error.status === 402,
  );
  assert.equal(client.status().email, "owner@example.test");

  const checkout = await client.checkout();
  assert.equal(checkout.checkoutUrl, "https://checkout.example.test/session");
  const event = {
    id: "evt_client_seat",
    type: "checkout.session.completed",
    data: {
      object: {
        mode: "payment",
        payment_status: "paid",
        metadata: { accountId: checkouts[0].client_reference_id },
      },
    },
  };
  const webhook = await fetch(`${baseUrl}/api/stripe/webhook`, {
    method: "POST",
    headers: { "stripe-signature": "test-signature" },
    body: JSON.stringify(event),
  });
  assert.equal(webhook.status, 200);
  const activated = await client.activate("Test Mac");
  assert.equal(activated.active, true);
  assert.equal(activated.email, "owner@example.test");
  client.close();

  const restoredClient = await createLicenseClient({
    dataDir,
    serviceUrl: baseUrl,
    publicKey: service.publicKey,
    required: true,
    machineId,
  });
  assert.equal(restoredClient.status().active, true);
  const clonedClient = await createLicenseClient({
    dataDir,
    serviceUrl: baseUrl,
    publicKey: service.publicKey,
    required: true,
    machineId: "d".repeat(64),
  });
  assert.equal(clonedClient.status().active, false);
  restoredClient.close();
  clonedClient.close();
});

test("licensed server gates the library but leaves activation endpoints available", async () => {
  const { baseUrl: licenseUrl, service } = await startLicenseService();
  const vaultDataDir = await mkdtemp(path.join(os.tmpdir(), "home-photo-vault-licensed-"));
  const vault = await createVault({
    dataDir: vaultDataDir,
    token: "vault-access-token",
    licensing: {
      required: true,
      serviceUrl: licenseUrl,
      publicKey: service.publicKey,
      machineId: "e".repeat(64),
    },
  });
  await new Promise((resolve) => vault.server.listen(0, "127.0.0.1", resolve));
  const { port } = vault.server.address();
  const vaultUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer vault-access-token" };

  try {
    const library = await fetch(`${vaultUrl}/api/photos`, { headers });
    assert.equal(library.status, 402);
    assert.equal((await library.json()).code, "license_required");

    const status = await fetch(`${vaultUrl}/api/license/status`, { headers });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).active, false);

    const page = await fetch(vaultUrl);
    assert.equal(page.status, 200);
  } finally {
    await vault.close();
    await rm(vaultDataDir, { recursive: true, force: true });
  }
});
