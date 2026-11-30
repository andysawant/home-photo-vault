import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { createLicenseService } from "../server.mjs";

const fixtures = [];

async function startService() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "home-photo-vault-license-"));
  const emails = [];
  const stripeRequests = [];
  const service = await createLicenseService({
    dataDir,
    config: {
      LICENSE_PUBLIC_URL: "https://licenses.example.test",
      RESEND_FROM: "Photo Vault <hello@example.test>",
      STRIPE_PRICE_ID: "price_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
    },
    mailer: {
      emails: {
        async send(message) {
          emails.push(message);
          return { error: null };
        },
      },
    },
    stripeClient: {
      checkout: {
        sessions: {
          async create(options) {
            stripeRequests.push(options);
            return { url: "https://checkout.example.test/session" };
          },
        },
      },
      webhooks: {
        constructEvent(body, signature, secret) {
          assert.equal(signature, "valid-signature");
          assert.equal(secret, "whsec_test");
          return JSON.parse(body.toString("utf8"));
        },
      },
    },
  });
  await new Promise((resolve) => service.server.listen(0, "127.0.0.1", resolve));
  const { port } = service.server.address();
  const fixture = {
    baseUrl: `http://127.0.0.1:${port}`,
    dataDir,
    emails,
    service,
    stripeRequests,
  };
  fixtures.push(fixture);
  return fixture;
}

async function postJson(baseUrl, route, body, sessionToken) {
  return fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async ({ dataDir, service }) => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }));
});

test("email verification, paid seat checkout, transfer, and signed leases enforce one active Mac", async () => {
  const { baseUrl, emails, service, stripeRequests } = await startService();
  const requestCode = await postJson(baseUrl, "/api/auth/request-code", { email: "Owner@Example.test" });
  assert.equal(requestCode.status, 200);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, "owner@example.test");
  const code = emails[0].text.match(/\b\d{6}\b/)[0];

  const verified = await postJson(baseUrl, "/api/auth/verify-code", {
    email: "owner@example.test",
    code,
  });
  assert.equal(verified.status, 200);
  const { sessionToken } = await verified.json();

  const checkout = await postJson(baseUrl, "/api/billing/checkout", {}, sessionToken);
  assert.equal(checkout.status, 200);
  assert.equal((await checkout.json()).checkoutUrl, "https://checkout.example.test/session");
  assert.equal(stripeRequests[0].line_items[0].price, "price_test");
  assert.deepEqual(stripeRequests[0].metadata, { accountId: stripeRequests[0].client_reference_id, seatCount: "1" });

  const webhook = {
    id: "evt_paid_seat",
    type: "checkout.session.completed",
    data: {
      object: {
        mode: "payment",
        payment_status: "paid",
        metadata: { accountId: stripeRequests[0].client_reference_id },
      },
    },
  };
  const deliverWebhook = () => fetch(`${baseUrl}/api/stripe/webhook`, {
    method: "POST",
    headers: { "stripe-signature": "valid-signature" },
    body: JSON.stringify(webhook),
  });
  assert.equal((await deliverWebhook()).status, 200);
  assert.equal((await deliverWebhook()).status, 200);

  const firstMachine = "a".repeat(64);
  const firstActivation = await postJson(baseUrl, "/api/devices/activate", {
    machineId: firstMachine,
    name: "Mac one",
  }, sessionToken);
  assert.equal(firstActivation.status, 200);
  const firstLicense = await firstActivation.json();
  const [claimsPart, signaturePart] = firstLicense.lease.split(".");
  const payload = Buffer.from(claimsPart, "base64url");
  assert.equal(verify(null, payload, createPublicKey(service.publicKey), Buffer.from(signaturePart, "base64url")), true);
  const claims = JSON.parse(payload.toString("utf8"));
  assert.equal(claims.machineId, firstMachine);
  assert.equal(claims.expiresAt - claims.issuedAt, 30 * 24 * 60 * 60);

  const secondMachine = "b".repeat(64);
  const blockedActivation = await postJson(baseUrl, "/api/devices/activate", {
    machineId: secondMachine,
    name: "Mac two",
  }, sessionToken);
  assert.equal(blockedActivation.status, 402);
  assert.equal((await blockedActivation.json()).code, "device_seat_required");

  const transfer = await postJson(baseUrl, "/api/devices/transfer", {
    machineId: secondMachine,
    name: "Replacement Mac",
    fromDeviceId: firstLicense.deviceId,
  }, sessionToken);
  assert.equal(transfer.status, 200);
  const secondLicense = await transfer.json();
  assert.notEqual(secondLicense.deviceId, firstLicense.deviceId);

  const oldRefresh = await postJson(baseUrl, "/api/licenses/refresh", {
    machineId: firstMachine,
    deviceId: firstLicense.deviceId,
  }, sessionToken);
  assert.equal(oldRefresh.status, 403);

  const newRefresh = await postJson(baseUrl, "/api/licenses/refresh", {
    machineId: secondMachine,
    deviceId: secondLicense.deviceId,
  }, sessionToken);
  assert.equal(newRefresh.status, 200);
  assert.ok((await newRefresh.json()).lease);

  const account = await fetch(`${baseUrl}/api/account`, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(account.status, 200);
  assert.deepEqual((await account.json()).devices.map((device) => device.id), [secondLicense.deviceId]);
});
