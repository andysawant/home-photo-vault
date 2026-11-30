const tokenForm = document.querySelector("#token-form");
const tokenInput = document.querySelector("#token");
const accessMessage = document.querySelector("#access-message");
const connection = document.querySelector("#connection");
const uploadMessage = document.querySelector("#upload-message");
const uploadForm = document.querySelector("#upload-form");
const folderForm = document.querySelector("#folder-form");
const folderMessage = document.querySelector("#folder-message");
const licenseEmailForm = document.querySelector("#license-email-form");
const licenseCodeForm = document.querySelector("#license-code-form");
const licenseMessage = document.querySelector("#license-message");
const folderPickerButton = document.querySelector("#select-folder-button");
const today = new Date();
const defaultTakenAt = new Date(today.getTime() - today.getTimezoneOffset() * 60_000)
  .toISOString()
  .slice(0, 16);
document.querySelector("#taken-at").value = defaultTakenAt;

let token = localStorage.getItem("home-photo-vault-token") ?? "";
tokenInput.value = token;
if (!["localhost", "127.0.0.1", "::1"].includes(window.location.hostname)) {
  folderPickerButton.hidden = true;
}

function authHeaders(extra = {}) {
  return { ...extra, Authorization: `Bearer ${token}` };
}

function localDay() {
  const date = new Date();
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: authHeaders(options.headers ?? {}),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error ?? `Request failed (${response.status})`);
    error.status = response.status;
    error.details = body;
    throw error;
  }
  return response.json();
}

function mediaElement(photo, objectUrl) {
  const media = photo.mediaType.startsWith("video/")
    ? document.createElement("video")
    : document.createElement("img");
  media.src = objectUrl;
  if (media instanceof HTMLVideoElement) {
    media.controls = true;
    media.playsInline = true;
  } else {
    media.alt = photo.filename;
    media.loading = "lazy";
  }

  const card = document.createElement("article");
  card.className = "photo-card";
  card.append(media);
  const details = document.createElement("div");
  details.className = "photo-details";
  const date = document.createElement("time");
  date.dateTime = photo.takenAt;
  date.textContent = new Date(photo.takenAt).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const name = document.createElement("span");
  name.className = "filename";
  name.textContent = photo.filename;
  details.append(date, name);
  card.append(details);
  return card;
}

async function renderPhotos(container, photos) {
  container.replaceChildren();
  for (const photo of photos) {
    const response = await fetch(`/media/${encodeURIComponent(photo.id)}`, { headers: authHeaders() });
    if (!response.ok) continue;
    container.append(mediaElement(photo, URL.createObjectURL(await response.blob())));
  }
}

function renderFolders(folders) {
  const container = document.querySelector("#folder-list");
  container.replaceChildren();
  for (const folder of folders) {
    const item = document.createElement("article");
    item.className = "folder-item";
    const details = document.createElement("div");
    details.className = "folder-details";
    const folderPath = document.createElement("strong");
    folderPath.textContent = folder.path;
    const status = document.createElement("span");
    status.textContent = folder.error
      ? `Error: ${folder.error}`
      : folder.status === "ready"
        ? `Watching · scanned ${new Date(folder.lastScannedAt).toLocaleString()}`
        : folder.status === "scanning"
          ? "Scanning…"
          : folder.status === "starting"
            ? "Starting watcher…"
            : "Watcher unavailable";
    details.append(folderPath, status);

    const actions = document.createElement("div");
    actions.className = "folder-actions";
    const rescan = document.createElement("button");
    rescan.type = "button";
    rescan.className = "quiet-button";
    rescan.textContent = "Rescan";
    rescan.addEventListener("click", async () => {
      try {
        await request(`/api/folders/${encodeURIComponent(folder.id)}/rescan`, { method: "POST" });
        await loadFolders();
      } catch (error) {
        folderMessage.textContent = error.message;
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "quiet-button";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      try {
        await request(`/api/folders/${encodeURIComponent(folder.id)}`, { method: "DELETE" });
        await loadLibrary();
      } catch (error) {
        folderMessage.textContent = error.message;
      }
    });
    actions.append(rescan, remove);
    item.append(details, actions);
    container.append(item);
  }
}

async function loadFolders() {
  const result = await request("/api/folders");
  renderFolders(result.folders);
  return result.folders;
}

async function pollFolderScans() {
  try {
    const folders = await loadFolders();
    if (folders.some((folder) => folder.status === "starting" || folder.status === "scanning")) {
      setTimeout(pollFolderScans, 1500);
    }
  } catch (error) {
    folderMessage.textContent = error.message;
  }
}

async function loadLicenseAccount(status) {
  const accountSection = document.querySelector("#license-account");
  if (!status.email) {
    accountSection.hidden = true;
    return;
  }
  try {
    const account = await request("/api/license/account");
    accountSection.hidden = false;
    document.querySelector("#license-seats").textContent =
      `${account.seatCount} paid seat${account.seatCount === 1 ? "" : "s"} · ${account.activeDeviceCount} active Mac${account.activeDeviceCount === 1 ? "" : "s"}`;
    const deviceList = document.querySelector("#license-devices");
    deviceList.replaceChildren();
    for (const device of account.devices) {
      const item = document.createElement("article");
      item.className = "device-item";
      const details = document.createElement("span");
      details.textContent = `${device.name} · last checked ${new Date(device.last_seen_at).toLocaleDateString()}`;
      const transfer = document.createElement("button");
      transfer.type = "button";
      transfer.className = "quiet-button";
      transfer.textContent = "Replace with this Mac";
      transfer.addEventListener("click", async () => {
        if (!window.confirm(`Transfer this seat from ${device.name}? The old Mac will be blocked when it next checks its license.`)) return;
        try {
          await request("/api/license/transfer", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fromDeviceId: device.id }),
          });
          licenseMessage.textContent = "Seat transferred to this Mac.";
          await loadLibrary();
        } catch (error) {
          licenseMessage.textContent = error.message;
        }
      });
      item.append(details, transfer);
      deviceList.append(item);
    }
  } catch (error) {
    accountSection.hidden = true;
    if (error.status === 401) {
      licenseEmailForm.hidden = false;
      licenseCodeForm.hidden = true;
    }
    licenseMessage.textContent = error.message;
  }
}

async function showLicensePanel(status) {
  document.querySelector("#license-section").hidden = !status.required || status.active;
  document.querySelector("#license-status").textContent = status.message;
  if (status.email) {
    document.querySelector("#license-email").value = status.email;
    licenseEmailForm.hidden = true;
    licenseCodeForm.hidden = true;
  } else {
    licenseEmailForm.hidden = false;
    licenseCodeForm.hidden = true;
  }
  await loadLicenseAccount(status);
}

async function loadLibrary() {
  const license = await request("/api/license/status");
  await showLicensePanel(license);
  if (license.required && !license.active) {
    document.querySelector("#folders-section").hidden = true;
    document.querySelector("#highlights-section").hidden = true;
    document.querySelector("#upload-section").hidden = true;
    document.querySelector("#library-section").hidden = true;
    document.querySelector("#empty-state").hidden = true;
    connection.textContent = "Activation needed";
    connection.classList.remove("online");
    return false;
  }
  const [library, highlights, folders] = await Promise.all([
    request("/api/photos?limit=100"),
    request(`/api/highlights?day=${localDay()}`),
    request("/api/folders"),
  ]);
  await Promise.all([
    renderPhotos(document.querySelector("#library-grid"), library.photos),
    renderPhotos(document.querySelector("#highlights-grid"), highlights.photos),
  ]);
  document.querySelector("#library-section").hidden = false;
  document.querySelector("#highlights-section").hidden = false;
  document.querySelector("#upload-section").hidden = false;
  document.querySelector("#folders-section").hidden = false;
  document.querySelector("#empty-state").hidden = library.photos.length > 0;
  renderFolders(folders.folders);
  document.querySelector("#highlights-title").textContent = `On this day · ${highlights.photos.length}`;
  connection.textContent = "Connected";
  connection.classList.add("online");
  return true;
}

tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  token = tokenInput.value.trim();
  try {
    await loadLibrary();
    localStorage.setItem("home-photo-vault-token", token);
    accessMessage.textContent = "";
  } catch (error) {
    connection.textContent = "Not connected";
    connection.classList.remove("online");
    accessMessage.textContent = error.message;
    if (error.status === 401) {
      token = "";
      localStorage.removeItem("home-photo-vault-token");
    }
  }
});

licenseEmailForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = document.querySelector("#license-email").value.trim();
  licenseMessage.textContent = "Sending a verification code…";
  try {
    await request("/api/license/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    licenseCodeForm.hidden = false;
    licenseMessage.textContent = "Check your email for a 6-digit code.";
  } catch (error) {
    licenseMessage.textContent = error.message;
  }
});

licenseCodeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = document.querySelector("#license-email").value.trim();
  const code = document.querySelector("#license-code").value.trim();
  licenseMessage.textContent = "Verifying email and activating this Mac…";
  try {
    await request("/api/license/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code }),
    });
    licenseMessage.textContent = "Email verified.";
    await loadLibrary();
  } catch (error) {
    licenseMessage.textContent = error.message;
    const status = await request("/api/license/status").catch(() => null);
    if (status?.email) await showLicensePanel(status);
  }
});

document.querySelector("#activate-license-button").addEventListener("click", async () => {
  licenseMessage.textContent = "Checking purchase and activating…";
  try {
    await request("/api/license/activate", { method: "POST" });
    await loadLibrary();
  } catch (error) {
    licenseMessage.textContent = error.message;
  }
});

document.querySelector("#buy-seat-button").addEventListener("click", async () => {
  licenseMessage.textContent = "Opening secure checkout…";
  try {
    const result = await request("/api/license/checkout", { method: "POST" });
    window.location.assign(result.checkoutUrl);
  } catch (error) {
    licenseMessage.textContent = error.message;
  }
});

folderForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const folderPath = document.querySelector("#folder-path").value.trim();
  folderMessage.textContent = "Adding folder and scanning its photos…";
  try {
    await request("/api/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: folderPath }),
    });
    folderForm.reset();
    folderMessage.textContent = "Folder added. The initial scan may take a while.";
    await loadLibrary();
    pollFolderScans();
  } catch (error) {
    folderMessage.textContent = error.message;
  }
});

folderPickerButton.addEventListener("click", async () => {
  folderPickerButton.disabled = true;
  folderMessage.textContent = "Choose a folder in the Mac dialog…";
  try {
    const result = await request("/api/folders/select", { method: "POST" });
    document.querySelector("#folder-path").value = result.path;
    folderMessage.textContent = "Folder selected. Choose Add folder to index it.";
  } catch (error) {
    folderMessage.textContent = error.message;
  } finally {
    folderPickerButton.disabled = false;
  }
});

document.querySelector("#refresh-button").addEventListener("click", async () => {
  try {
    await loadLibrary();
  } catch (error) {
    accessMessage.textContent = error.message;
  }
});

document.querySelector("#today-button").addEventListener("click", async () => {
  try {
    const result = await request(`/api/highlights?day=${localDay()}`);
    await renderPhotos(document.querySelector("#highlights-grid"), result.photos);
    document.querySelector("#highlights-title").textContent = `On this day · ${result.photos.length}`;
  } catch (error) {
    accessMessage.textContent = error.message;
  }
});

uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const files = [...document.querySelector("#files").files];
  if (files.length === 0) return;
  uploadMessage.textContent = `Backing up ${files.length} file${files.length === 1 ? "" : "s"}…`;
  let uploaded = 0;
  let duplicates = 0;
  try {
    const takenAt = new Date(document.querySelector("#taken-at").value).toISOString();
    for (const file of files) {
      const response = await fetch("/api/upload", {
        method: "POST",
        headers: authHeaders({
          "Content-Type": file.type,
          "X-Photo-Filename": encodeURIComponent(file.name),
          "X-Photo-Taken-At": takenAt,
        }),
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Upload failed (${response.status})`);
      if (result.duplicate) duplicates++;
      else uploaded++;
    }
    uploadMessage.textContent = `Backed up ${uploaded} file${uploaded === 1 ? "" : "s"}; skipped ${duplicates} duplicate${duplicates === 1 ? "" : "s"}.`;
    uploadForm.reset();
    document.querySelector("#taken-at").value = defaultTakenAt;
    await loadLibrary();
  } catch (error) {
    uploadMessage.textContent = error.message;
  }
});

fetch("/api/health")
  .then((response) => response.json())
  .then(() => {
    connection.textContent = token ? "Connecting…" : "Token needed";
    if (token) tokenForm.requestSubmit();
  })
  .catch(() => {
    connection.textContent = "Server unavailable";
  });
