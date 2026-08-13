import http from "node:http";
import fs from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { ffmpegVersion, probeMany } from "./lib/probe.js";
import { publicFormats, FORMAT_BY_ID } from "./lib/formats.js";
import { planJobs } from "./lib/plan.js";

function planWithDisk(opts) {
  const draft = planJobs({ ...opts, existing: [] });
  if (opts.overwrite) return draft;
  const existing = draft.map((j) => j.output).filter((p) => existsSync(p));
  if (!existing.length) return draft;
  return planJobs({ ...opts, existing });
}
import { RemuxQueue } from "./lib/remux.js";
import { pickFiles, pickFolder, revealInFinder, openPath } from "./lib/picker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT) || 4781;
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";

let ffmpegInfo = { ready: false, version: null, error: null };
const queue = new RemuxQueue({ ffmpeg: FFMPEG });
let busy = false;

async function bootFfmpeg() {
  try {
    ffmpegInfo = { ready: true, version: await ffmpegVersion(FFMPEG), error: null };
  } catch (err) {
    ffmpegInfo = {
      ready: false,
      version: null,
      error: "FFmpeg not found. Install it (brew install ffmpeg) and restart Remux.",
    };
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const type =
    headers["Content-Type"] ||
    (typeof body === "object" && !Buffer.isBuffer(body)
      ? "application/json; charset=utf-8"
      : "text/plain; charset=utf-8");
  res.writeHead(status, { "Content-Type": type, ...headers });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 4_000_000) {
        reject(new Error("Request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function serveStatic(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) {
    send(res, 403, "Forbidden");
    return;
  }
  try {
    const st = await stat(file);
    if (!st.isFile()) {
      send(res, 404, "Not found");
      return;
    }
    const ext = path.extname(file);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  } catch {
    send(res, 404, "Not found");
  }
}

function sse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const sendEvent = (event, data) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  return sendEvent;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /api/status") {
      send(res, 200, { ...ffmpegInfo, port: PORT });
      return;
    }

    if (route === "GET /api/formats") {
      send(res, 200, { formats: publicFormats() });
      return;
    }

    if (route === "POST /api/pick-files") {
      const paths = await pickFiles();
      send(res, 200, { paths });
      return;
    }

    if (route === "POST /api/pick-folder") {
      const paths = await pickFolder();
      send(res, 200, { path: paths[0] || null });
      return;
    }

    if (route === "POST /api/probe") {
      const body = await readJson(req);
      const paths = Array.isArray(body.paths) ? body.paths.filter((p) => typeof p === "string") : [];
      if (!paths.length) {
        send(res, 400, { error: "No paths" });
        return;
      }
      const results = await probeMany(paths.slice(0, 200), { ffprobe: FFPROBE });
      send(res, 200, { results });
      return;
    }

    if (route === "POST /api/plan") {
      const body = await readJson(req);
      if (!FORMAT_BY_ID[body.formatId]) {
        send(res, 400, { error: "Unknown format" });
        return;
      }
      const jobs = planWithDisk({
        items: body.items || [],
        formatId: body.formatId,
        outputDir: body.outputDir || null,
        overwrite: !!body.overwrite,
        adaptSubs: body.adaptSubs !== false,
      });
      send(res, 200, { jobs });
      return;
    }

    if (route === "POST /api/remux") {
      if (busy) {
        send(res, 409, { error: "A remux is already running" });
        return;
      }
      const body = await readJson(req);
      if (!FORMAT_BY_ID[body.formatId]) {
        send(res, 400, { error: "Unknown format" });
        return;
      }
      const jobs = planWithDisk({
        items: body.items || [],
        formatId: body.formatId,
        outputDir: body.outputDir || null,
        overwrite: !!body.overwrite,
        adaptSubs: body.adaptSubs !== false,
      }).filter((j) => j.ok);

      if (!jobs.length) {
        send(res, 400, { error: "Nothing to remux" });
        return;
      }

      busy = true;
      const sendEvent = sse(res);
      const onStart = (d) => sendEvent("job-start", d);
      const onProg = (d) => sendEvent("progress", d);
      const onDone = (d) => sendEvent("job-done", d);
      const onErr = (d) => sendEvent("job-error", d);
      const onComplete = (d) => {
        sendEvent("complete", d);
        cleanup();
        res.end();
      };
      const cleanup = () => {
        busy = false;
        queue.off("job-start", onStart);
        queue.off("progress", onProg);
        queue.off("job-done", onDone);
        queue.off("job-error", onErr);
        queue.off("complete", onComplete);
      };
      req.on("close", () => {
        if (busy) queue.cancel();
      });
      queue.on("job-start", onStart);
      queue.on("progress", onProg);
      queue.on("job-done", onDone);
      queue.on("job-error", onErr);
      queue.on("complete", onComplete);
      sendEvent("queue", { count: jobs.length });
      queue.runAll(jobs).catch((err) => {
        sendEvent("fatal", { error: err.message || String(err) });
        cleanup();
        res.end();
      });
      return;
    }

    if (route === "POST /api/cancel") {
      queue.cancel();
      send(res, 200, { ok: true });
      return;
    }

    if (route === "POST /api/reveal") {
      const body = await readJson(req);
      if (!body.path) {
        send(res, 400, { error: "No path" });
        return;
      }
      await revealInFinder(body.path);
      send(res, 200, { ok: true });
      return;
    }

    if (route === "POST /api/open") {
      const body = await readJson(req);
      if (!body.path) {
        send(res, 400, { error: "No path" });
        return;
      }
      await openPath(body.path);
      send(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET") {
      await serveStatic(req, res);
      return;
    }

    send(res, 404, { error: "Not found" });
  } catch (err) {
    if (!res.headersSent) send(res, 500, { error: err.message || String(err) });
  }
});

await bootFfmpeg();

server.listen(PORT, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`Remux ${ffmpegInfo.ready ? ffmpegInfo.version : "no ffmpeg"} → ${url}`);
  if (process.env.NO_OPEN !== "1") {
    const opener =
      process.platform === "darwin"
        ? `open "${url}"`
        : process.platform === "win32"
          ? `start "" "${url}"`
          : `xdg-open "${url}"`;
    exec(opener);
  }
});
