import { publicFormats } from "./shared/formats.js";
import { planJobs } from "./shared/plan.js";

const state = {
  formats: publicFormats(),
  files: [],
  formatId: "mkv",
  outputDir: null,
  adaptSubs: true,
  overwrite: false,
  running: false,
  jobs: [],
  desktop: false,
  fmtKind: "video",
};

const $ = (id) => document.getElementById(id);

function isTauri() {
  return !!(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

function tauri() {
  return window.__TAURI__;
}

async function invoke(cmd, args) {
  return tauri().core.invoke(cmd, args);
}

const http = {
  async status() {
    const res = await fetch("/api/status");
    return res.json();
  },
  async pickFiles() {
    const res = await fetch("/api/pick-files", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data.paths || [];
  },
  async pickFolder() {
    const res = await fetch("/api/pick-folder", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data.path || null;
  },
  async expand(paths) {
    return paths;
  },
  async probe(paths) {
    const res = await fetch("/api/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data.results || [];
  },
  async exist(paths) {
    return paths.filter(() => false);
  },
  async remux(jobs, onEvent) {
    const res = await fetch("/api/remux", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: state.files.map((f) => ({ media: f.media, include: [...f.include] })),
        formatId: state.formatId,
        outputDir: state.outputDir,
        overwrite: state.overwrite,
        adaptSubs: state.adaptSubs,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || res.statusText);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() || "";
      for (const part of parts) {
        const ev = (part.match(/^event: (.+)$/m) || [])[1];
        const dataLine = part.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        const data = JSON.parse(dataLine.slice(6));
        onEvent({ kind: ev, ...data });
      }
    }
  },
  cancel() {
    return fetch("/api/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  },
  reveal(path) {
    return fetch("/api/reveal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
  },
  open(path) {
    return fetch("/api/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
  },
};

const desktop = {
  async status() {
    return invoke("status");
  },
  async pickFiles() {
    return invoke("pick_files");
  },
  async pickFolder() {
    return invoke("pick_folder");
  },
  async expand(paths) {
    return invoke("expand_paths", { paths });
  },
  async probe(paths) {
    const data = await invoke("probe", { paths });
    return data.results || [];
  },
  async exist(paths) {
    if (!paths.length) return [];
    return invoke("paths_exist", { paths });
  },
  async remux(jobs, onEvent) {
    const unlisten = await tauri().event.listen("remux", (e) => onEvent(e.payload));
    try {
      await invoke("remux", { jobs });
    } finally {
      unlisten();
    }
  },
  cancel() {
    return invoke("cancel_remux");
  },
  reveal(path) {
    return invoke("reveal", { path });
  },
  open(path) {
    return invoke("open_path", { path });
  },
};

const api = isTauri() ? desktop : http;

function fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function fmtTime(sec) {
  if (!sec || !Number.isFinite(sec)) return "—";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function streamChip(s) {
  const type = s.codec_type?.[0] || "?";
  let detail = (s.codec || s.codec_name || "?").toUpperCase();
  if (s.codec_type === "video" && s.width) detail += ` ${s.width}×${s.height}`;
  if (s.codec_type === "audio" && s.channels) detail += ` ${s.channels}ch`;
  if (s.language && s.language !== "und") detail += ` ${s.language}`;
  if (s.disposition?.attached_pic) detail = "COVER";
  return { type, detail, index: s.index };
}

async function boot() {
  if (isTauri()) {
    document.documentElement.classList.add("tauri");
    state.desktop = true;
    const hint = $("drop-hint");
    if (hint) hint.textContent = "Drop files here, or add them from Finder. Large movies stay on disk.";
    bindDesktopDrag();
  }

  try {
    const status = await api.status();
    const pill = $("ffmpeg-pill");
    if (status.ready) {
      pill.textContent = `FFmpeg ${status.version}  ·  stream-copy only`;
      pill.className = "pill ok";
    } else {
      pill.textContent = status.error || "FFmpeg missing";
      pill.className = "pill bad";
    }
  } catch {
    $("ffmpeg-pill").textContent = isTauri() ? "FFmpeg missing" : "Server offline";
    $("ffmpeg-pill").className = "pill bad";
  }

  renderFormats();
  bind();
}

function bind() {
  $("btn-add").onclick = $("btn-add-main").onclick = addFiles;
  $("btn-path").onclick = $("btn-path-main").onclick = () => $("path-dialog").showModal();
  $("btn-clear").onclick = () => {
    state.files = [];
    renderFiles();
    refreshPlan();
  };
  $("btn-out").onclick = chooseOut;
  $("btn-out-reset").onclick = () => {
    state.outputDir = null;
    $("out-label").textContent = "Next to each original";
    $("btn-out-reset").hidden = true;
    refreshPlan();
  };
  $("opt-adapt").onchange = (e) => {
    state.adaptSubs = e.target.checked;
    refreshPlan();
  };
  $("opt-overwrite").onchange = (e) => {
    state.overwrite = e.target.checked;
    refreshPlan();
  };
  $("tab-video").onclick = $("tab-audio").onclick = (e) => {
    state.fmtKind = e.currentTarget.dataset.kind;
    const current = state.formats.find((f) => f.id === state.formatId);
    if (current && current.kind !== state.fmtKind) {
      const first = state.formats.find((f) => f.kind === state.fmtKind);
      if (first) state.formatId = first.id;
    }
    renderFormats();
    refreshPlan();
  };
  $("btn-run").onclick = runRemux;
  $("btn-cancel").onclick = () => api.cancel();
  $("path-form").onsubmit = (e) => {
    const val = e.submitter?.value;
    if (val === "add") {
      const paths = $("path-input").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (paths.length) ingest(paths);
    }
    $("path-input").value = "";
  };
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
      e.preventDefault();
      addFiles();
    }
  });
}

async function bindDesktopDrag() {
  try {
    const webview = tauri().webview.getCurrentWebview();
    await webview.onDragDropEvent((event) => {
      const type = event.payload?.type;
      if (type === "over" || type === "enter") document.body.classList.add("drop-target");
      if (type === "leave" || type === "drop") document.body.classList.remove("drop-target");
      if (type === "drop" && event.payload.paths?.length) ingest(event.payload.paths);
    });
  } catch {
    // older API
  }
}

async function addFiles() {
  try {
    const paths = await api.pickFiles();
    if (paths?.length) await ingest(paths);
  } catch (err) {
    alert(err.message);
  }
}

async function chooseOut() {
  try {
    const path = await api.pickFolder();
    if (!path) return;
    state.outputDir = path;
    $("out-label").textContent = path;
    $("btn-out-reset").hidden = false;
    refreshPlan();
  } catch (err) {
    alert(err.message);
  }
}

async function ingest(rawPaths) {
  let paths = rawPaths;
  try {
    paths = await api.expand(rawPaths);
  } catch {
    // keep originals
  }
  const results = await api.probe(paths);
  for (const r of results) {
    if (!r.ok) {
      state.files.push({
        id: r.path,
        error: r.error,
        media: { path: r.path, name: r.name, streams: [], duration: 0, size: 0 },
        include: new Set(),
        status: "error",
      });
      continue;
    }
    const id = r.media.path;
    if (state.files.some((f) => f.id === id)) continue;
    state.files.push({
      id,
      media: r.media,
      include: new Set(r.media.streams.map((s) => s.index)),
      status: "ready",
      error: null,
      progress: 0,
      output: null,
    });
  }
  renderFiles();
  refreshPlan();
}

function renderFiles() {
  const empty = $("empty");
  const list = $("file-list");
  $("btn-clear").hidden = !state.files.length;
  if (!state.files.length) {
    empty.hidden = false;
    list.hidden = true;
    list.innerHTML = "";
    return;
  }
  empty.hidden = true;
  list.hidden = false;
  list.innerHTML = state.files.map((f) => fileCard(f)).join("");
  list.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.onclick = () => {
      state.files = state.files.filter((x) => x.id !== btn.dataset.remove);
      renderFiles();
      refreshPlan();
    };
  });
  list.querySelectorAll("[data-stream]").forEach((btn) => {
    btn.onclick = () => {
      const file = state.files.find((x) => x.id === btn.dataset.file);
      const idx = Number(btn.dataset.stream);
      if (!file) return;
      if (file.include.has(idx)) file.include.delete(idx);
      else file.include.add(idx);
      renderFiles();
      refreshPlan();
    };
  });
  list.querySelectorAll("[data-reveal]").forEach((btn) => {
    btn.onclick = () => api.reveal(btn.dataset.reveal);
  });
  list.querySelectorAll("[data-open]").forEach((btn) => {
    btn.onclick = () => api.open(btn.dataset.open);
  });
}

function fileCard(f) {
  const m = f.media;
  const chips = (m.streams || []).map((s) => {
    const c = streamChip(s);
    const on = f.include.has(s.index);
    return `<button type="button" class="chip ${c.type} ${on ? "" : "off"}" data-stream="${s.index}" data-file="${esc(f.id)}">${esc(c.detail)}</button>`;
  }).join("");
  const cls = f.status === "error" ? "bad" : f.status === "done" ? "done" : "";
  const status = f.status === "running"
    ? `<div class="bar"><i style="width:${f.progress || 4}%"></i></div><div class="file-status">${esc(f.note || "Copying streams…")}</div>`
    : f.status === "done"
      ? `<div class="file-status ok">Wrote ${esc((f.output || "").split("/").pop())}</div>
         <div class="file-links">
           <button type="button" class="ghost" data-reveal="${esc(f.output)}">Reveal</button>
           <button type="button" class="ghost" data-open="${esc(f.output)}">Open</button>
         </div>`
      : f.status === "error"
        ? `<div class="file-status err">${esc(f.error)}</div>`
        : "";
  return `<li class="file-card ${cls}">
    <div class="file-top">
      <div>
        <div class="file-name">${esc(m.name)}</div>
        <div class="file-meta">${fmtBytes(m.size)}  ·  ${fmtTime(m.duration)}  ·  ${esc(m.formatLongName || m.formatName || "media")}</div>
      </div>
      <button type="button" class="icon-btn" data-remove="${esc(f.id)}" aria-label="Remove">✕</button>
    </div>
    <div class="chips">${chips || `<span class="file-status err">${esc(f.error || "No streams")}</span>`}</div>
    ${status}
  </li>`;
}

function selectedFormat() {
  return state.formats.find((f) => f.id === state.formatId) || state.formats[0];
}

function renderFormats() {
  const list = state.formats.filter((f) => f.kind === state.fmtKind);
  $("fmt-grid").innerHTML = list.map(fmtBtn).join("");
  $("tab-video").classList.toggle("on", state.fmtKind === "video");
  $("tab-audio").classList.toggle("on", state.fmtKind === "audio");
  const cur = selectedFormat();
  $("picked-name").textContent = cur.label;
  $("picked-ext").textContent = `.${cur.ext}`;
  $("picked-blurb").textContent = cur.blurb;
  document.querySelectorAll(".fmt").forEach((btn) => {
    btn.onclick = () => {
      state.formatId = btn.dataset.id;
      const f = state.formats.find((x) => x.id === btn.dataset.id);
      if (f) state.fmtKind = f.kind;
      renderFormats();
      refreshPlan();
    };
  });
}

function fmtBtn(f) {
  const on = f.id === state.formatId ? "on" : "";
  const mark = formatMark(f);
  return `<button type="button" class="fmt ${on} ${mark}" data-id="${f.id}" title="${esc(f.blurb)}">
    <span class="lab">${esc(f.label)}</span>
  </button>`;
}

function formatMark(f) {
  if (!state.files.length) return "";
  const jobs = state.jobs.filter((j) => j.formatId === f.id);
  if (!jobs.length) return "";
  const ok = jobs.filter((j) => j.ok).length;
  if (ok === jobs.length) return "";
  if (ok === 0) return "no";
  return "mix";
}

function planOpts(formatId, existing) {
  return {
    items: state.files.filter((f) => !f.error || f.media.streams.length).map((f) => ({
      media: f.media,
      include: [...f.include],
    })),
    formatId,
    outputDir: state.outputDir,
    overwrite: state.overwrite,
    adaptSubs: state.adaptSubs,
    existing,
  };
}

async function refreshPlan() {
  if (!state.files.length) {
    state.jobs = [];
    $("job-preview").hidden = true;
    $("btn-run").disabled = true;
    $("compat-summary").textContent = "";
    $("run-note").textContent = "";
    renderFormats();
    return;
  }

  const draft = [];
  for (const format of state.formats) {
    draft.push(...planJobs(planOpts(format.id, [])));
  }
  let existing = [];
  if (!state.overwrite) {
    try {
      existing = await api.exist(draft.map((j) => j.output));
    } catch {
      existing = [];
    }
  }
  const all = existing.length
    ? state.formats.flatMap((format) => planJobs(planOpts(format.id, existing)))
    : draft;
  state.jobs = all;
  const current = all.filter((j) => j.formatId === state.formatId);
  const ok = current.filter((j) => j.ok);
  $("compat-summary").textContent = ok.length
    ? `${ok.length} of ${current.length} can stream-copy`
    : current.length
      ? "Nothing can copy into this container"
      : "";
  $("btn-run").disabled = !ok.length || state.running;
  $("btn-run").textContent = ok.length > 1 ? `Remux ${ok.length} files` : ok.length === 1 ? "Remux 1 file" : "Remux";
  const preview = $("job-preview");
  preview.hidden = !current.length;
  preview.innerHTML = current.map((j) => {
    const dest = j.output.split("/").pop();
    const err = j.ok ? "" : ` — ${j.error}`;
    return `<div class="preview-row">
      <strong>${esc(j.name)}</strong> → <span class="to">${esc(dest)}</span>${j.ok ? "" : `<div class="file-status err">${esc(err.trim())}</div>`}
    </div>`;
  }).join("");
  $("run-note").textContent = ok.length
    ? "FFmpeg will run with -c copy. Quality and duration stay identical."
    : "";
  renderFormats();
}

async function runRemux() {
  const current = state.jobs.filter((j) => j.formatId === state.formatId && j.ok);
  if (!current.length) return;
  state.running = true;
  $("btn-run").disabled = true;
  $("btn-cancel").hidden = false;
  try {
    await api.remux(current, handleEvent);
  } catch (err) {
    alert(err.message);
  }
  state.running = false;
  $("btn-cancel").hidden = true;
  $("btn-run").disabled = false;
  refreshPlan();
}

function handleEvent(data) {
  const kind = data.kind || data.type;
  if (kind === "job-start") {
    const f = findFile(data.job?.source);
    if (f) {
      f.status = "running";
      f.progress = 2;
      f.note = "Copying streams…";
      renderFiles();
    }
  }
  if (kind === "progress") {
    const f = findFile(data.job?.source);
    if (f) {
      f.status = "running";
      if (data.percent) f.progress = data.percent;
      f.note = data.speed ? `Copying · ${data.speed}` : "Copying streams…";
      renderFiles();
    }
  }
  if (kind === "job-done") {
    const f = findFile(data.job?.source);
    if (f) {
      f.status = "done";
      f.progress = 100;
      f.output = data.job.output;
      renderFiles();
    }
  }
  if (kind === "job-error") {
    const f = findFile(data.job?.source);
    if (f) {
      f.status = data.status === "cancelled" ? "ready" : "error";
      f.error = data.error;
      renderFiles();
    }
  }
}

function findFile(source) {
  return state.files.find((f) => f.id === source || f.media.path === source);
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

boot();
