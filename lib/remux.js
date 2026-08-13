import { spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";

export class RemuxQueue extends EventEmitter {
  constructor({ ffmpeg = "ffmpeg" } = {}) {
    super();
    this.ffmpeg = ffmpeg;
    this.current = null;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
    if (this.current) {
      this.current.kill("SIGTERM");
      setTimeout(() => {
        if (this.current) this.current.kill("SIGKILL");
      }, 1500);
    }
  }

  async runAll(jobs) {
    this.cancelled = false;
    const results = [];
    for (let i = 0; i < jobs.length; i++) {
      if (this.cancelled) {
        results.push({ ...jobs[i], status: "cancelled" });
        continue;
      }
      const job = jobs[i];
      this.emit("job-start", { index: i, job });
      try {
        await this.runOne(job, i);
        results.push({ ...job, status: "done" });
        this.emit("job-done", { index: i, job });
      } catch (err) {
        const status = this.cancelled ? "cancelled" : "error";
        const error = err.message || String(err);
        results.push({ ...job, status, error });
        this.emit("job-error", { index: i, job, error, status });
      }
    }
    this.emit("complete", { results });
    return results;
  }

  async runOne(job, index) {
    await mkdir(path.dirname(job.output), { recursive: true });
    try {
      await access(job.output);
      // exists — ffmpeg -y overwrites
    } catch {
      // fine
    }

    const args = buildArgs(job);
    await new Promise((resolve, reject) => {
      const child = spawn(this.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      this.current = child;
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        const fields = {};
        for (const line of lines) {
          const eq = line.indexOf("=");
          if (eq === -1) continue;
          fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }
        if (fields.out_time_ms || fields.out_time || fields.progress) {
          const outMs = Number(fields.out_time_ms || 0) / 1000;
          const duration = job.duration || 0;
          const percent = duration > 0 ? Math.min(99, (outMs / (duration * 1000)) * 100) : null;
          this.emit("progress", {
            index,
            job,
            outTimeMs: Number(fields.out_time_ms || 0),
            speed: fields.speed || "",
            percent,
            progress: fields.progress || "",
          });
        }
      });

      child.stderr.on("data", (d) => {
        stderr += d;
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });

      child.on("error", (err) => {
        this.current = null;
        reject(err);
      });

      child.on("close", (code) => {
        this.current = null;
        if (code === 0) {
          resolve();
          return;
        }
        if (this.cancelled) {
          reject(new Error("Cancelled"));
          return;
        }
        const tail = stderr.trim().split("\n").slice(-6).join("\n");
        reject(new Error(tail || `ffmpeg exited ${code}`));
      });
    });
  }
}

export function buildArgs(job) {
  const args = [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-progress", "pipe:1",
    "-nostats",
    "-i", job.source,
  ];

  if (!job.mapped.length) {
    throw new Error("No streams to copy");
  }

  for (const m of job.mapped) {
    args.push("-map", `0:${m.index}`);
  }

  const adapt = job.mapped.filter((m) => m.action === "adapt-sub");
  if (adapt.length) {
    args.push("-c:v", "copy", "-c:a", "copy");
    for (const m of adapt) {
      const order = job.mapped.filter((x) => x.type === "subtitle").indexOf(m);
      if (order >= 0) args.push(`-c:s:${order}`, m.codec);
      else args.push("-c:s", m.codec);
    }
  } else {
    args.push("-c", "copy");
  }

  args.push("-map_metadata", "0", "-map_chapters", "0");

  if (Array.isArray(job.extraArgs)) args.push(...job.extraArgs);
  args.push("-f", job.muxer, job.output);
  return args;
}
