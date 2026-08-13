import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { probeFile } from "../lib/probe.js";
import { planJobs } from "../lib/plan.js";
import { RemuxQueue, buildArgs } from "../lib/remux.js";
import { canonCodec, FORMAT_BY_ID, formatAllows } from "../lib/formats.js";

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-400) || `${cmd} ${code}`));
    });
  });
}

async function makeClip(dir, name, args) {
  const out = path.join(dir, name);
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args, out]);
  return out;
}

test("h264+aac mp4 remuxes to mkv without codec change", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "remux-"));
  try {
    const src = await makeClip(dir, "src.mp4", [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=15",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    ]);
    const media = await probeFile(src);
    const [job] = planJobs({ items: [{ media }], formatId: "mkv", outputDir: dir, overwrite: true, adaptSubs: true });
    assert.equal(job.ok, true);
    assert.ok(job.mapped.some((m) => m.type === "video" && m.action === "copy"));
    assert.ok(job.mapped.some((m) => m.type === "audio" && m.action === "copy"));
    const q = new RemuxQueue();
    await q.runOne(job, 0);
    const out = await probeFile(job.output);
    const vIn = media.streams.find((s) => s.codec_type === "video");
    const vOut = out.streams.find((s) => s.codec_type === "video");
    const aIn = media.streams.find((s) => s.codec_type === "audio");
    const aOut = out.streams.find((s) => s.codec_type === "audio");
    assert.equal(vOut.codec, vIn.codec);
    assert.equal(aOut.codec, aIn.codec);
    assert.equal(vOut.width, 320);
    assert.match(out.formatName, /matroska/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("aac in mp4 extracts to m4a by copy", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "remux-"));
  try {
    const src = await makeClip(dir, "src.mp4", [
      "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=330:duration=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    ]);
    const media = await probeFile(src);
    const [job] = planJobs({ items: [{ media }], formatId: "m4a", outputDir: dir, overwrite: true, adaptSubs: false });
    assert.equal(job.ok, true);
    assert.ok(job.mapped.every((m) => m.type !== "video" || media.streams.find((s) => s.index === m.index)?.disposition?.attached_pic));
    await new RemuxQueue().runOne(job, 0);
    const out = await probeFile(job.output);
    assert.ok(out.streams.some((s) => s.codec_type === "audio" && s.codec === "aac"));
    assert.ok(!out.streams.some((s) => s.codec_type === "video" && !s.disposition.attached_pic));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("flac cannot remux into mp3 without encode", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "remux-"));
  try {
    const src = await makeClip(dir, "src.flac", [
      "-f", "lavfi", "-i", "sine=frequency=220:duration=0.5",
      "-c:a", "flac",
    ]);
    const media = await probeFile(src);
    const [job] = planJobs({ items: [{ media }], formatId: "mp3", outputDir: dir, overwrite: true, adaptSubs: false });
    assert.equal(job.ok, false);
    assert.match(job.error, /re-encod/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("h264 is rejected by webm", () => {
  const webm = FORMAT_BY_ID.webm;
  assert.equal(formatAllows(webm, { codec_type: "video", codec_name: "h264" }), false);
  assert.equal(formatAllows(webm, { codec_type: "video", codec_name: "vp9" }), true);
  assert.equal(formatAllows(webm, { codec_type: "audio", codec_name: "opus" }), true);
  assert.equal(formatAllows(webm, { codec_type: "audio", codec_name: "aac" }), false);
});

test("buildArgs never includes a video encoder", () => {
  const args = buildArgs({
    source: "/tmp/a.mkv",
    output: "/tmp/a.mp4",
    muxer: "mp4",
    mapped: [
      { index: 0, type: "video", action: "copy" },
      { index: 1, type: "audio", action: "copy" },
    ],
    extraArgs: ["-movflags", "+faststart"],
  });
  assert.ok(args.includes("-c") && args.includes("copy"));
  assert.ok(!args.some((a) => /libx264|libx265|aac|libmp3lame|libopus/.test(a)));
});

test("codec aliases collapse families", () => {
  assert.equal(canonCodec("hvc1"), "hevc");
  assert.equal(canonCodec("avc1"), "h264");
  assert.equal(canonCodec("pcm_s24le"), "pcm");
});

test("same basename in one batch gets unique outputs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "remux-"));
  try {
    const mp4 = await makeClip(dir, "sample.mp4", [
      "-f", "lavfi", "-i", "testsrc=duration=0.4:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    ]);
    const flac = await makeClip(dir, "sample.flac", [
      "-f", "lavfi", "-i", "sine=frequency=220:duration=0.4",
      "-c:a", "flac",
    ]);
    const items = [{ media: await probeFile(mp4) }, { media: await probeFile(flac) }];
    const jobs = planJobs({ items, formatId: "mkv", outputDir: dir, overwrite: true, adaptSubs: false });
    assert.equal(jobs[0].ok && jobs[1].ok, true);
    assert.notEqual(jobs[0].output, jobs[1].output);
    const q = new RemuxQueue();
    await q.runOne(jobs[0], 0);
    await q.runOne(jobs[1], 1);
    const a = await probeFile(jobs[0].output);
    const b = await probeFile(jobs[1].output);
    assert.ok(a.streams.some((s) => s.codec === "h264"));
    assert.ok(b.streams.some((s) => s.codec === "flac"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
