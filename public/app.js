const tokenForm = document.querySelector("#token-form");
const tokenInput = document.querySelector("#token");
const accessMessage = document.querySelector("#access-message");
const connection = document.querySelector("#connection");
const uploadMessage = document.querySelector("#upload-message");
const uploadForm = document.querySelector("#upload-form");
const today = new Date();
const defaultTakenAt = new Date(today.getTime() - today.getTimezoneOffset() * 60_000)
  .toISOString()
  .slice(0, 16);
document.querySelector("#taken-at").value = defaultTakenAt;

let token = localStorage.getItem("home-photo-vault-token") ?? "";
tokenInput.value = token;

function authHeaders(extra = {}) {
  return { ...extra, Authorization: `Bearer ${token}` };
}

function localDay() {
  const date = new Date();
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function request(path) {
  const response = await fetch(path, { headers: authHeaders() });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `Request failed (${response.status})`);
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

async function loadLibrary() {
  const [library, highlights] = await Promise.all([
    request("/api/photos?limit=100"),
    request(`/api/highlights?day=${localDay()}`),
  ]);
  await Promise.all([
    renderPhotos(document.querySelector("#library-grid"), library.photos),
    renderPhotos(document.querySelector("#highlights-grid"), highlights.photos),
  ]);
  document.querySelector("#library-section").hidden = false;
  document.querySelector("#highlights-section").hidden = false;
  document.querySelector("#upload-section").hidden = false;
  document.querySelector("#empty-state").hidden = library.photos.length > 0;
  document.querySelector("#highlights-title").textContent = `On this day · ${highlights.photos.length}`;
  connection.textContent = "Connected";
  connection.classList.add("online");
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
    token = "";
    localStorage.removeItem("home-photo-vault-token");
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
