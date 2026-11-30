import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Resend } from "resend";
import Stripe from "stripe";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CODE_COOLDOWN_MS = 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const DEVICE_LEASE_TTL_SECONDS = 30 * 24 * 60 * 60;

function json(res, status, value) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

async function readBody(req, maxBytes = 32 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      req.resume();
      throw new RequestError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  try {
    return JSON.parse((await readBody(req)).toString("utf8"));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "Request body must be valid JSON.");
  }
}

async function readObjectBody(req) {
  const body = await readJsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError(400, "Request body must be an object.");
  }
  return body;
}

function normalizeEmail(value) {
  if (typeof value !== "string") throw new RequestError(400, "Enter a valid email address.");
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new RequestError(400, "Enter a valid email address.");
  }
  return email;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function equalHex(first, second) {
  const a = Buffer.from(first, "hex");
  const b = Buffer.from(second, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function loadSigningKey(dataDir, configuredKey) {
  if (configuredKey) {
    const privateKey = createPrivateKey(configuredKey.replaceAll("\\n", "\n"));
    return { privateKey, publicKey: createPublicKey(privateKey) };
  }

  const privateKeyPath = path.join(dataDir, "license-signing-private.pem");
  try {
    const privateKey = createPrivateKey(await readFile(privateKeyPath));
    return { privateKey, publicKey: createPublicKey(privateKey) };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const pair = generateKeyPairSync("ed25519");
  await writeFile(privateKeyPath, pair.privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
    flag: "wx",
  });
  return pair;
}

async function loadCodeSecret(dataDir) {
  const secretPath = path.join(dataDir, "email-code-secret");
  try {
    return (await readFile(secretPath, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const secret = randomBytes(32).toString("hex");
  await writeFile(secretPath, `${secret}\n`, { mode: 0o600, flag: "wx" });
  return secret;
}

export async function createLicenseService({
  dataDir = path.join(homedir(), "PhotoVaultLicenseService"),
  config = process.env,
  mailer: injectedMailer,
  stripeClient: injectedStripe,
  signingKey,
} = {}) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  const { privateKey, publicKey } = await loadSigningKey(dataDir, signingKey ?? config.LICENSE_SIGNING_PRIVATE_KEY);
  const codeSecret = await loadCodeSecret(dataDir);
  const databasePath = path.join(dataDir, "licenses.sqlite");
  const db = new DatabaseSync(databasePath);
  await chmod(databasePath, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      seat_count INTEGER NOT NULL DEFAULT 0 CHECK (seat_count >= 0),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_codes (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      machine_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS devices_active_machine_idx
      ON devices(machine_id) WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS devices_active_account_idx
      ON devices(account_id) WHERE revoked_at IS NULL;
    CREATE TABLE IF NOT EXISTS processed_stripe_events (
      event_id TEXT PRIMARY KEY,
      processed_at TEXT NOT NULL
    );
  `);

  const resend = injectedMailer ?? (config.RESEND_API_KEY ? new Resend(config.RESEND_API_KEY) : null);
  const stripe = injectedStripe ?? (config.STRIPE_SECRET_KEY ? new Stripe(config.STRIPE_SECRET_KEY) : null);
  const publicBaseUrl = String(config.LICENSE_PUBLIC_URL ?? "http://localhost:8790").replace(/\/+$/, "");
  const publicUrl = new URL(publicBaseUrl);
  if (config.NODE_ENV === "production" && publicUrl.protocol !== "https:") {
    throw new Error("LICENSE_PUBLIC_URL must use HTTPS in production.");
  }

  function codeDigest(email, code) {
    return createHmac("sha256", codeSecret).update(`${email}\0${code}`).digest("hex");
  }

  function accountForSession(req) {
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
      throw new RequestError(401, "Sign in with your email to continue.");
    }
    const tokenHash = hash(authorization.slice(7));
    const session = db.prepare(
      "SELECT accounts.id, accounts.email, accounts.seat_count FROM sessions JOIN accounts ON accounts.id = sessions.account_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?",
    ).get(tokenHash, new Date().toISOString());
    if (!session) throw new RequestError(401, "Your sign-in has expired. Verify your email again.");
    return session;
  }

  function signLease(account, device) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      accountId: account.id,
      deviceId: device.id,
      email: account.email,
      machineId: device.machine_id,
      issuedAt,
      expiresAt: issuedAt + DEVICE_LEASE_TTL_SECONDS,
    };
    const payload = Buffer.from(JSON.stringify(claims));
    const signature = sign(null, payload, privateKey);
    return {
      deviceId: device.id,
      lease: `${payload.toString("base64url")}.${signature.toString("base64url")}`,
      expiresAt: new Date(claims.expiresAt * 1000).toISOString(),
    };
  }

  function validateMachine(body) {
    if (typeof body.machineId !== "string" || !/^[a-f0-9]{64}$/.test(body.machineId)) {
      throw new RequestError(400, "Invalid machine identifier.");
    }
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
    return { machineId: body.machineId, name: name || "Mac" };
  }

  function activateDevice(account, machineId, name) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const currentAccount = db.prepare("SELECT * FROM accounts WHERE id = ?").get(account.id);
      const current = db.prepare(
        "SELECT * FROM devices WHERE account_id = ? AND machine_id = ? AND revoked_at IS NULL",
      ).get(account.id, machineId);
      if (current) {
        db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
          .run(new Date().toISOString(), current.id);
        db.exec("COMMIT");
        return signLease(currentAccount, current);
      }

      const duplicateMachine = db.prepare(
        "SELECT 1 FROM devices WHERE machine_id = ? AND revoked_at IS NULL LIMIT 1",
      ).get(machineId);
      if (duplicateMachine) throw new RequestError(409, "This Mac is already registered to another account.");

      const activeCount = db.prepare(
        "SELECT COUNT(*) AS count FROM devices WHERE account_id = ? AND revoked_at IS NULL",
      ).get(account.id).count;
      if (activeCount >= currentAccount.seat_count) {
        throw new RequestError(402, "No unused device seats. Purchase a seat or transfer one from another Mac.", {
          code: "device_seat_required",
          seatCount: currentAccount.seat_count,
          activeDeviceCount: activeCount,
        });
      }

      const now = new Date().toISOString();
      const device = { id: randomUUID(), account_id: account.id, machine_id: machineId, name };
      db.prepare(
        "INSERT INTO devices (id, account_id, machine_id, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(device.id, account.id, machineId, name, now, now);
      db.exec("COMMIT");
      return signLease(currentAccount, device);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function handleStripeEvent(event) {
    if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
      return;
    }
    const session = event.data.object;
    if (session.mode !== "payment" || session.payment_status !== "paid") return;
    const accountId = session.metadata?.accountId;
    if (typeof accountId !== "string") throw new Error("Checkout session is missing its account metadata.");

    db.exec("BEGIN IMMEDIATE");
    try {
      const alreadyProcessed = db.prepare(
        "SELECT 1 FROM processed_stripe_events WHERE event_id = ?",
      ).get(event.id);
      if (alreadyProcessed) {
        db.exec("COMMIT");
        return;
      }
      const updated = db.prepare("UPDATE accounts SET seat_count = seat_count + 1 WHERE id = ?").run(accountId);
      if (updated.changes !== 1) throw new Error("Stripe checkout refers to an unknown account.");
      db.prepare("INSERT INTO processed_stripe_events (event_id, processed_at) VALUES (?, ?)")
        .run(event.id, new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", publicBaseUrl);
      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, { ok: true, service: "home-photo-vault-license" });
      }
      if (req.method === "GET" && url.pathname === "/api/license-key") {
        res.writeHead(200, {
          "Cache-Control": "public, max-age=3600",
          "Content-Type": "text/plain; charset=utf-8",
        });
        return res.end(publicKey.export({ type: "spki", format: "pem" }));
      }
      if (req.method === "GET" && ["/purchase/success", "/purchase/cancelled"].includes(url.pathname)) {
        const complete = url.pathname.endsWith("success");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Photo Vault purchase</title><p>${complete ? "Payment received. Return to Photo Vault and choose “Check purchase and activate this Mac”." : "Purchase cancelled. Return to Photo Vault when you are ready."}</p>`);
      }
      if (req.method === "POST" && url.pathname === "/api/stripe/webhook") {
        if (!stripe || !config.STRIPE_WEBHOOK_SECRET) throw new RequestError(503, "Billing webhook is not configured.");
        const signature = req.headers["stripe-signature"];
        if (typeof signature !== "string") throw new RequestError(400, "Missing Stripe signature.");
        let event;
        try {
          event = stripe.webhooks.constructEvent(
            await readBody(req, 1024 * 1024),
            signature,
            config.STRIPE_WEBHOOK_SECRET,
          );
        } catch {
          throw new RequestError(400, "Invalid Stripe webhook signature.");
        }
        await handleStripeEvent(event);
        return json(res, 200, { received: true });
      }

      if (req.method === "POST" && url.pathname === "/api/auth/request-code") {
        const body = await readObjectBody(req);
        const email = normalizeEmail(body.email);
        const previous = db.prepare("SELECT created_at FROM email_codes WHERE email = ?").get(email);
        if (previous && Date.now() - Date.parse(previous.created_at) < EMAIL_CODE_COOLDOWN_MS) {
          throw new RequestError(429, "Wait a minute before requesting another code.");
        }
        if (!resend || !config.RESEND_FROM) throw new RequestError(503, "Email verification is not configured.");
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const createdAt = new Date();
        const expiresAt = new Date(createdAt.getTime() + EMAIL_CODE_TTL_MS);
        db.prepare(
          "INSERT INTO email_codes (email, code_hash, created_at, expires_at, attempts) VALUES (?, ?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0",
        ).run(email, codeDigest(email, code), createdAt.toISOString(), expiresAt.toISOString());
        const { error } = await resend.emails.send({
          from: config.RESEND_FROM,
          to: email,
          subject: "Your Home Photo Vault sign-in code",
          text: `Your verification code is ${code}. It expires in 10 minutes.`,
        });
        if (error) {
          db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
          console.error("Email delivery failed:", error.message);
          throw new RequestError(503, "Could not send the verification email. Try again later.");
        }
        return json(res, 200, { sent: true, message: "If email delivery is available, a code will arrive shortly." });
      }

      if (req.method === "POST" && url.pathname === "/api/auth/verify-code") {
        const body = await readObjectBody(req);
        const email = normalizeEmail(body.email);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        const record = db.prepare("SELECT * FROM email_codes WHERE email = ?").get(email);
        if (!record || Date.parse(record.expires_at) <= Date.now() || record.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
          db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
          throw new RequestError(400, "That code is invalid or expired. Request a new one.");
        }
        const submittedHash = codeDigest(email, code);
        if (!/^\d{6}$/.test(code) || !equalHex(record.code_hash, submittedHash)) {
          db.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
          throw new RequestError(400, "That code is invalid or expired. Request a new one.");
        }
        db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
        let account = db.prepare("SELECT * FROM accounts WHERE email = ?").get(email);
        if (!account) {
          const accountId = randomUUID();
          db.prepare("INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)")
            .run(accountId, email, new Date().toISOString());
          account = db.prepare("SELECT * FROM accounts WHERE id = ?").get(accountId);
        }
        const sessionToken = randomBytes(32).toString("base64url");
        const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
        db.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)")
          .run(hash(sessionToken), account.id, expiresAt);
        return json(res, 200, { sessionToken, expiresAt, email: account.email });
      }

      const account = accountForSession(req);
      if (req.method === "GET" && url.pathname === "/api/account") {
        const devices = db.prepare(
          "SELECT id, name, created_at, last_seen_at FROM devices WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at",
        ).all(account.id);
        return json(res, 200, {
          email: account.email,
          seatCount: account.seat_count,
          activeDeviceCount: devices.length,
          devices,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/billing/checkout") {
        if (!stripe || !config.STRIPE_PRICE_ID) throw new RequestError(503, "Billing is not configured.");
        const checkout = await stripe.checkout.sessions.create({
          mode: "payment",
          line_items: [{ price: config.STRIPE_PRICE_ID, quantity: 1 }],
          client_reference_id: account.id,
          metadata: { accountId: account.id, seatCount: "1" },
          success_url: `${publicBaseUrl}/purchase/success`,
          cancel_url: `${publicBaseUrl}/purchase/cancelled`,
        });
        return json(res, 200, { checkoutUrl: checkout.url });
      }

      if (req.method === "POST" && url.pathname === "/api/devices/activate") {
        const body = await readObjectBody(req);
        const { machineId, name } = validateMachine(body);
        return json(res, 200, activateDevice(account, machineId, name));
      }

      if (req.method === "POST" && url.pathname === "/api/devices/transfer") {
        const body = await readObjectBody(req);
        const { machineId, name } = validateMachine(body);
        if (typeof body.fromDeviceId !== "string") throw new RequestError(400, "Choose a device to replace.");
        db.exec("BEGIN IMMEDIATE");
        try {
          const currentAccount = db.prepare("SELECT * FROM accounts WHERE id = ?").get(account.id);
          const oldDevice = db.prepare(
            "SELECT * FROM devices WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
          ).get(body.fromDeviceId, account.id);
          if (!oldDevice) throw new RequestError(404, "The selected device is no longer active.");
          if (oldDevice.machine_id === machineId) {
            db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
              .run(new Date().toISOString(), oldDevice.id);
            db.exec("COMMIT");
            return json(res, 200, signLease(currentAccount, oldDevice));
          }
          const occupied = db.prepare(
            "SELECT 1 FROM devices WHERE machine_id = ? AND revoked_at IS NULL LIMIT 1",
          ).get(machineId);
          if (occupied) throw new RequestError(409, "This Mac is already registered to another account.");
          const now = new Date().toISOString();
          const newDevice = { id: randomUUID(), account_id: account.id, machine_id: machineId };
          db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").run(now, oldDevice.id);
          db.prepare(
            "INSERT INTO devices (id, account_id, machine_id, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
          ).run(newDevice.id, account.id, machineId, name, now, now);
          db.exec("COMMIT");
          return json(res, 200, signLease(currentAccount, newDevice));
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }

      if (req.method === "POST" && url.pathname === "/api/licenses/refresh") {
        const body = await readObjectBody(req);
        const { machineId } = validateMachine(body);
        const device = db.prepare(
          "SELECT * FROM devices WHERE id = ? AND account_id = ? AND machine_id = ? AND revoked_at IS NULL",
        ).get(body.deviceId, account.id, machineId);
        if (!device) throw new RequestError(403, "This Mac is no longer an active device for the account.", { code: "device_revoked" });
        db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
          .run(new Date().toISOString(), device.id);
        return json(res, 200, signLease(account, device));
      }

      const deviceMatch = url.pathname.match(/^\/api\/devices\/([0-9a-f-]{36})$/i);
      if (deviceMatch && req.method === "DELETE") {
        const result = db.prepare(
          "UPDATE devices SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
        ).run(new Date().toISOString(), deviceMatch[1], account.id);
        return result.changes
          ? json(res, 200, { revoked: true })
          : json(res, 404, { error: "Active device not found." });
      }

      return json(res, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof RequestError) return json(res, error.status, { error: error.message, ...error.details });
      console.error("License service request failed:", error);
      if (!res.headersSent) return json(res, 500, { error: "Internal server error." });
      res.destroy(error);
    }
  });

  return {
    server,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    close() {
      db.close();
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

class RequestError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function main() {
  const dataDir = process.env.LICENSE_DATA_DIR ?? path.join(homedir(), "PhotoVaultLicenseService");
  const port = Number(process.env.LICENSE_PORT ?? 8790);
  const host = process.env.LICENSE_HOST ?? "0.0.0.0";
  const service = await createLicenseService({ dataDir });
  service.server.listen(port, host, () => {
    console.log(`Home Photo Vault license service listening on port ${port}`);
    console.log("Configure this public key in each server installation:");
    console.log(service.publicKey);
    if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET || !process.env.STRIPE_PRICE_ID) {
      console.warn("Stripe billing is not fully configured.");
    }
    if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM) {
      console.warn("Resend email delivery is not configured.");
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
