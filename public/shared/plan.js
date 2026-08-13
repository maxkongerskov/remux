import { FORMAT_BY_ID, formatAllows, canonCodec } from "./formats.js";

export function planJobs({ items, formatId, outputDir, overwrite, adaptSubs, existing = [] }) {
  const format = FORMAT_BY_ID[formatId];
  if (!format) throw new Error(`Unknown format: ${formatId}`);

  const taken = new Set();
  const existingSet = new Set((existing || []).map(normalizePath));
  return items.map((item) => planOne(item, format, { outputDir, overwrite, adaptSubs, taken, existingSet }));
}

function planOne(item, format, options) {
  const media = item.media;
  const include = new Set(
    Array.isArray(item.include)
      ? item.include.map(Number)
      : media.streams.map((s) => s.index)
  );

  const mapped = [];
  const skipped = [];
  const selected = media.streams.filter((s) => include.has(s.index));

  for (const stream of selected) {
    const allow = formatAllows(format, stream);
    if (allow === true) {
      mapped.push({
        index: stream.index,
        type: stream.codec_type,
        codec: stream.codec || canonCodec(stream.codec_name),
        action: "copy",
        label: streamLabel(stream),
      });
      continue;
    }

    const canAdapt =
      options.adaptSubs &&
      format.adaptSubsTo &&
      stream.codec_type === "subtitle" &&
      isTextSub(stream);

    if (canAdapt) {
      mapped.push({
        index: stream.index,
        type: "subtitle",
        codec: format.adaptSubsTo,
        action: "adapt-sub",
        label: `${streamLabel(stream)} → ${format.adaptSubsTo}`,
      });
      continue;
    }

    skipped.push({
      index: stream.index,
      type: stream.codec_type,
      codec: stream.codec || stream.codec_name,
      label: streamLabel(stream),
      reason: skipReason(allow, format, stream),
    });
  }

  if (format.singleAudio) {
    const audios = mapped.filter((m) => m.type === "audio");
    if (audios.length > 1) {
      for (const extra of audios.slice(1)) {
        mapped.splice(mapped.indexOf(extra), 1);
        skipped.push({
          ...extra,
          reason: `${format.label} holds a single audio stream — extra tracks dropped`,
        });
      }
    }
  }

  if (format.audioOnly) {
    for (const m of [...mapped]) {
      if (m.type === "video" && !isCover(media, m.index)) {
        mapped.splice(mapped.indexOf(m), 1);
        skipped.push({
          ...m,
          reason: `${format.label} is audio-only — video left out (no re-encode)`,
        });
      }
    }
  }

  const hasAudio = mapped.some((m) => m.type === "audio");
  const hasVideo = mapped.some((m) => m.type === "video" && !isCover(media, m.index));
  const hasCover = mapped.some((m) => isCover(media, m.index));
  const hasUseful = hasAudio || hasVideo || (hasCover && mapped.some((m) => m.action === "copy"));

  const output = outputPath(media, format, options);
  const sameFile = normalizePath(output) === normalizePath(media.path);
  const blocked = !hasUseful || sameFile;

  let error = null;
  if (!hasUseful) {
    error = format.audioOnly
      ? `No ${format.label}-compatible audio to copy. Remux never re-encodes.`
      : `Nothing in this file can live in ${format.label} without re-encoding.`;
  } else if (sameFile) {
    error = "Output would overwrite the source with the same name. Pick another folder or format.";
  }

  return {
    id: media.path,
    source: media.path,
    name: media.name,
    duration: media.duration,
    size: media.size,
    formatId: format.id,
    muxer: format.muxer,
    ext: format.ext,
    output,
    mapped,
    skipped,
    ok: !blocked,
    error,
    extraArgs: format.extraArgs({ streams: media.streams }),
  };
}

function langTag(language) {
  if (!language || language === "und") return "";
  return ` ${language}`;
}

function isCover(media, index) {
  const s = media.streams.find((x) => x.index === index);
  return !!(s && s.disposition?.attached_pic);
}

function isTextSub(stream) {
  const c = stream.codec || canonCodec(stream.codec_name);
  return ["srt", "ass", "webvtt", "mov_text", "text", "subrip"].includes(c);
}

function skipReason(allow, format, stream) {
  if (allow === "audio-only") return `${format.label} is an audio container`;
  if (allow === "attachments") return `${format.label} cannot keep attachments (fonts, etc.)`;
  if (allow === "data") return `${format.label} cannot keep data streams`;
  const codec = (stream.codec || stream.codec_name || "this codec").toUpperCase();
  return `${codec} cannot be stream-copied into ${format.label}`;
}

function streamLabel(stream) {
  const codec = (stream.codec || stream.codec_name || "?").toUpperCase();
  if (stream.codec_type === "video") {
    const dim = stream.width && stream.height ? ` ${stream.width}×${stream.height}` : "";
    return `${codec}${dim}`;
  }
  if (stream.codec_type === "audio") {
    const ch = stream.channels ? ` ${stream.channels}ch` : "";
    return `${codec}${ch}${langTag(stream.language)}`;
  }
  if (stream.codec_type === "subtitle") {
    return `${codec}${langTag(stream.language)}`;
  }
  return `${stream.codec_type} ${codec}`;
}

function outputPath(media, format, options) {
  const dir = options.outputDir ? normalizePath(options.outputDir) : media.dir;
  const ext = extension(media.name);
  const base = basename(media.name, ext);
  const srcExt = ext.replace(/^\./, "");
  let dest = joinPath(dir, `${base}.${format.ext}`);
  if (normalizePath(dest) === normalizePath(media.path)) {
    dest = joinPath(dir, `${base}-remux.${format.ext}`);
  }
  return uniquify(dest, options.taken, srcExt, options.overwrite, media.path, options.existingSet);
}

function uniquify(dest, taken, srcExt, overwrite, sourcePath, existingSet) {
  const reserved = taken || new Set();
  const blocked = (p) => {
    const abs = normalizePath(p);
    if (reserved.has(abs)) return true;
    if (abs === normalizePath(sourcePath)) return true;
    if (!overwrite && existingSet?.has(abs)) return true;
    return false;
  };
  if (!blocked(dest)) {
    reserved.add(normalizePath(dest));
    return dest;
  }
  const dir = dirname(dest);
  const fileExt = extension(dest);
  const name = basename(dest, fileExt);
  const tag = srcExt || "remux";
  let candidate = joinPath(dir, `${name}-${tag}${fileExt}`);
  let i = 2;
  while (blocked(candidate)) {
    candidate = joinPath(dir, `${name}-${tag}-${i}${fileExt}`);
    i += 1;
  }
  reserved.add(normalizePath(candidate));
  return candidate;
}

export function normalizePath(p) {
  if (!p) return "";
  let s = String(p).replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(s)) return s;
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

function joinPath(dir, name) {
  const d = String(dir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return `${d}/${name}`;
}

function basename(p, ext) {
  const name = String(p).replace(/\\/g, "/").split("/").pop() || p;
  if (ext && name.toLowerCase().endsWith(String(ext).toLowerCase())) {
    return name.slice(0, -ext.length);
  }
  return name;
}

function dirname(p) {
  const s = String(p).replace(/\\/g, "/");
  const i = s.lastIndexOf("/");
  return i <= 0 ? s : s.slice(0, i);
}

function extension(p) {
  const name = String(p).replace(/\\/g, "/").split("/").pop() || "";
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i) : "";
}
