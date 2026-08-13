import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { canonCodec } from "./formats.js";

function run(cmd, args, { timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timed out`));
    }, timeout);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = stderr.trim().split("\n").slice(-4).join(" ").slice(0, 400);
        reject(new Error(msg || `${cmd} exited ${code}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function ffmpegVersion(bin = "ffmpeg") {
  const out = await run(bin, ["-version"]);
  const line = out.split("\n")[0] || "";
  return line.replace(/^ffmpeg version /i, "").split(" ")[0];
}

export async function probeFile(filePath, { ffprobe = "ffprobe" } = {}) {
  const abs = path.resolve(filePath);
  const st = await stat(abs);
  if (!st.isFile()) throw new Error("Not a file");

  const raw = await run(ffprobe, [
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    "-show_chapters",
    abs,
  ]);
  const info = JSON.parse(raw);
  const format = info.format || {};
  const streams = (info.streams || []).map((s, i) => normalizeStream(s, i));
  const duration = Number(format.duration) || firstDuration(streams) || 0;

  return {
    path: abs,
    name: path.basename(abs),
    dir: path.dirname(abs),
    ext: path.extname(abs).toLowerCase(),
    size: st.size,
    duration,
    bitRate: Number(format.bit_rate) || 0,
    formatName: format.format_name || "",
    formatLongName: format.format_long_name || "",
    tags: format.tags || {},
    chapters: (info.chapters || []).length,
    streams,
  };
}

function firstDuration(streams) {
  for (const s of streams) {
    if (s.duration) return s.duration;
  }
  return 0;
}

function normalizeStream(s, fallbackIndex) {
  const type = s.codec_type;
  const tags = s.tags || {};
  const disp = s.disposition || {};
  const fps = parseFps(s.avg_frame_rate) || parseFps(s.r_frame_rate);
  return {
    index: typeof s.index === "number" ? s.index : fallbackIndex,
    codec_type: type,
    codec_name: s.codec_name || "unknown",
    codec: canonCodec(s.codec_name),
    codec_long_name: s.codec_long_name || "",
    profile: s.profile || "",
    width: s.width || 0,
    height: s.height || 0,
    pix_fmt: s.pix_fmt || "",
    fps,
    sample_rate: Number(s.sample_rate) || 0,
    channels: s.channels || 0,
    channel_layout: s.channel_layout || "",
    bit_rate: Number(s.bit_rate) || 0,
    duration: Number(s.duration) || 0,
    language: tags.language || tags.LANGUAGE || "",
    title: tags.title || "",
    disposition: {
      default: !!disp.default,
      forced: !!disp.forced,
      attached_pic: !!disp.attached_pic,
    },
  };
}

function parseFps(rate) {
  if (!rate || rate === "0/0") return 0;
  const [a, b] = String(rate).split("/").map(Number);
  if (!b) return Number(rate) || 0;
  return a / b;
}

export async function probeMany(paths, opts) {
  const results = [];
  for (const p of paths) {
    try {
      results.push({ ok: true, media: await probeFile(p, opts) });
    } catch (err) {
      results.push({
        ok: false,
        path: path.resolve(p),
        name: path.basename(p),
        error: err.message || String(err),
      });
    }
  }
  return results;
}
