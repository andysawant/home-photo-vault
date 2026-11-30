import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function createLicenseClient({ dataDir, serviceUrl, publicKey, required, machineId } = {}) {
  if (!required) return new LicenseClient({ required: false });
  if (!serviceUrl || !publicKey) {
    throw new Error("Licensed mode requires PHOTO_VAULT_LICENSE_SERVICE_URL and PHOTO_VAULT_LICENSE_PUBLIC_KEY.");
  }
  const parsedUrl = new URL(serviceUrl);
  if (parsedUrl.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname)) {
    throw new Error("The license service URL must use HTTPS.");
  }

  const resolvedMachine = machineId ?? await getMachineId(dataDir);
  const client = new LicenseClient({
    dataDir,
    machineId: resolvedMachine,
    publicKey: createPublicKey(publicKey.replaceAll("\\n", "\n")),
    required: true,
    serviceUrl: serviceUrl.replace(/\/+$/, ""),
  });
  await client.loadState();
  if (client.localLicenseIsValid() && client.state.sessionToken) {
    try {
      await client.refresh();
    } catch (error) {
      client.lastCheckError = error.message;
      console.warn(`License service unavailable; using the cached license until it expires: ${error.message}`);
    }
  }
  client.scheduleRefresh();
  return client;
}

class LicenseClient {
  constructor({ dataDir, machineId, publicKey, required, serviceUrl }) {
    this.dataDir = dataDir;
    this.machineId = machineId;
    this.publicKey = publicKey;
    this.required = required;
    this.serviceUrl = serviceUrl;
    this.statePath = dataDir ? path.join(dataDir, "license-state.json") : null;
    this.state = {};
    this.revoked = false;
    this.lastCheckError = null;
    this.timer = null;
  }

  async loadState() {
    try {
      this.state = JSON.parse(await readFile(this.statePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.state = {};
    }
    this.revoked = Boolean(this.state.revoked);
  }

  isAllowed() {
    return !this.required || (!this.revoked && this.localLicenseIsValid());
  }

  status() {
    const claims = this.readLeaseClaims();
    const valid = this.isAllowed();
    return {
      required: this.required,
      active: valid,
      email: this.state.email ?? null,
      deviceId: this.state.deviceId ?? null,
      expiresAt: claims ? new Date(claims.expiresAt * 1000).toISOString() : null,
      revoked: this.revoked,
      lastCheckError: this.lastCheckError,
      message: !this.required
        ? "Licensing is disabled in development mode."
        : valid
          ? "This Mac is licensed."
          : this.revoked
            ? "This device was removed from the account. Activate it again or transfer a seat."
            : "Activate a paid device seat to use the photo library.",
    };
  }

  async requestCode(email) {
    return this.request("/api/auth/request-code", { email });
  }

  async verifyEmail(email, code, name) {
    const result = await this.request("/api/auth/verify-code", { email, code });
    this.state.sessionToken = result.sessionToken;
    this.state.email = result.email;
    this.revoked = false;
    await this.saveState();
    return this.activate(name);
  }

  async activate(name = os.hostname()) {
    const result = await this.request(
      "/api/devices/activate",
      { machineId: this.machineId, name },
      true,
    );
    await this.saveLease(result);
    return this.status();
  }

  async transfer(fromDeviceId, name = os.hostname()) {
    const result = await this.request(
      "/api/devices/transfer",
      { fromDeviceId, machineId: this.machineId, name },
      true,
    );
    await this.saveLease(result);
    return this.status();
  }

  async checkout() {
    return this.request("/api/billing/checkout", {}, true);
  }

  async account() {
    return this.request("/api/account", null, true, "GET");
  }

  async refresh() {
    if (!this.state.sessionToken || !this.state.deviceId) return this.status();
    try {
      const result = await this.request(
        "/api/licenses/refresh",
        { deviceId: this.state.deviceId, machineId: this.machineId },
        true,
      );
      await this.saveLease(result);
      this.lastCheckError = null;
      return this.status();
    } catch (error) {
      if (error.code === "device_revoked") {
        this.revoked = true;
        this.state.revoked = true;
        await this.saveState();
      }
      throw error;
    }
  }

  async request(route, body, authenticated = false, method = "POST") {
    if (authenticated && !this.state.sessionToken) {
      throw new LicenseClientError(401, "Verify your email address first.");
    }
    let response;
    try {
      response = await fetch(`${this.serviceUrl}${route}`, {
        method,
        headers: {
          ...(body === null ? {} : { "Content-Type": "application/json" }),
          ...(authenticated ? { Authorization: `Bearer ${this.state.sessionToken}` } : {}),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error) {
      throw new LicenseClientError(503, `Could not reach the license service: ${error.message}`);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new LicenseClientError(response.status, result.error ?? `License service returned HTTP ${response.status}.`, result);
    }
    return result;
  }

  async saveLease(result) {
    this.state.lease = result.lease;
    this.state.deviceId = result.deviceId;
    this.state.revoked = false;
    this.revoked = false;
    await this.saveState();
  }

  async saveState() {
    if (!this.statePath) return;
    const temporaryPath = `${this.statePath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
    await rename(temporaryPath, this.statePath);
  }

  readLeaseClaims() {
    if (!this.state.lease || !this.publicKey) return null;
    const [payloadPart, signaturePart, extra] = this.state.lease.split(".");
    if (!payloadPart || !signaturePart || extra !== undefined) return null;
    try {
      const payload = Buffer.from(payloadPart, "base64url");
      const signature = Buffer.from(signaturePart, "base64url");
      if (!verify(null, payload, this.publicKey, signature)) return null;
      const claims = JSON.parse(payload.toString("utf8"));
      if (claims.machineId !== this.machineId || claims.deviceId !== this.state.deviceId) return null;
      return claims;
    } catch {
      return null;
    }
  }

  localLicenseIsValid() {
    const claims = this.readLeaseClaims();
    return Boolean(claims && claims.expiresAt > Math.floor(Date.now() / 1000));
  }

  scheduleRefresh() {
    if (!this.required) return;
    this.timer = setInterval(() => {
      if (!this.state.sessionToken || !this.state.deviceId) return;
      this.refresh().catch((error) => {
        this.lastCheckError = error.message;
        console.warn(`License refresh failed: ${error.message}`);
      });
    }, 24 * 60 * 60 * 1000);
    this.timer.unref();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
  }
}

export class LicenseClientError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.code = details.code;
    this.details = details;
  }
}

async function getMachineId(dataDir) {
  if (process.platform === "darwin") {
    try {
      const output = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8" });
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match) return createHash("sha256").update(`home-photo-vault\0${match[1]}`).digest("hex");
    } catch (error) {
      console.warn(`Could not read the Mac hardware identifier; using an installation ID: ${error.message}`);
    }
  }

  const idPath = path.join(dataDir, "machine-id");
  try {
    const identifier = (await readFile(idPath, "utf8")).trim();
    return createHash("sha256").update(`home-photo-vault\0${identifier}`).digest("hex");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const identifier = `${process.platform}:${os.hostname()}:${createHash("sha256").update(`${Date.now()}:${Math.random()}`).digest("hex")}`;
  await writeFile(idPath, `${identifier}\n`, { mode: 0o600, flag: "wx" });
  return createHash("sha256").update(`home-photo-vault\0${identifier}`).digest("hex");
}
