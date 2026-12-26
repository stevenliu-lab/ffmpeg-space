// Native host work for the 媒體轉碼器: running the system ffmpeg on an
// uploaded file. Actions reach this handler only through
// ctx.executePrivileged with the contract below.
//
// Each privileged invocation runs in a fresh sandbox filesystem, so the
// whole conversion finishes inside one call: the input arrives as base64,
// the finished file returns as base64, and the action stores it in
// ctx.blobs. Files too large for that round trip take the agent path in
// actions.ts instead.
//
// The format/encoder mapping is ported from ~/workspace/ffmpeg-space/
// server.py (build_ffmpeg_args), with three fixes found by testing:
// libopus needs -ar 48000 (44.1kHz sources fail), audio bitrates are
// capped to sane values (opus rejects >512k), and resolution scaling
// preserves aspect ratio without upscaling. Keep the copy in actions.ts
// (used to build the agent's ffmpeg command) in sync.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

const FFMPEG = "/usr/bin/ffmpeg";
const CONVERT_TIMEOUT_SECS = 1800;
// The daemon truncates very large privileged responses (verified on the
// yt-dlp space: ~25MB failed, 9.3MB succeeded), so bigger outputs report
// tooLarge and the action hands the job to the background agent instead.
const MAX_RETURN_BYTES = 10_000_000;

export const VIDEO_FORMATS = [
  "mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "mpg", "ts", "m4v", "3gp", "ogv", "gif",
] as const;
export const AUDIO_FORMATS = [
  "mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma", "aiff",
] as const;
export const IMAGE_FORMATS = ["png", "jpg", "webp", "bmp", "tiff", "avif"] as const;

// NOTE: contract schemas must be fully self-contained literals — the build
// extracts this block into a generated file without surrounding helpers.
export const privileged = definePrivilegedContracts({
  runConvert: {
    request: z.object({
      inputBase64: z.string().min(1),
      inputExt: z.string().min(1).max(10),
      format: z.enum([
        "mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "mpg", "ts", "m4v", "3gp", "ogv", "gif",
        "mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma", "aiff",
        "png", "jpg", "webp", "bmp", "tiff", "avif",
      ]),
      quality: z.enum(["高", "中", "低"]),
      resolution: z.enum(["原始", "1080p", "720p", "480p"]),
      // Custom output size in pixels; null keeps the original side /
      // auto-scales it to preserve the aspect ratio.
      width: z.number().int().min(1).max(8192).nullable(),
      height: z.number().int().min(1).max(8192).nullable(),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      fileSize: z.number().nullable(),
      base64: z.string().nullable(),
      tooLarge: z.boolean(),
    }),
    timeoutMs: 1_800_000,
  },
});

type Format =
  | (typeof VIDEO_FORMATS)[number]
  | (typeof AUDIO_FORMATS)[number]
  | (typeof IMAGE_FORMATS)[number];
type Quality = "高" | "中" | "低";
type Resolution = "原始" | "1080p" | "720p" | "480p";

const QUALITY: Record<Quality, { crf: string; videoBitrate: string; audioBitrate: string }> = {
  高: { crf: "18", videoBitrate: "2M", audioBitrate: "320k" },
  中: { crf: "23", videoBitrate: "1M", audioBitrate: "192k" },
  低: { crf: "28", videoBitrate: "500k", audioBitrate: "128k" },
};
const RESOLUTION_HEIGHT: Record<Resolution, number | null> = {
  原始: null,
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
};

// Custom pixel size as an ffmpeg scale filter. One side null = auto
// (-1, or -2 to stay even for video codecs that require it); both sides
// given = exactly that size. Null when the user filled in neither.
function customScale(
  width: number | null,
  height: number | null,
  even: boolean,
): string | null {
  if (width === null && height === null) return null;
  const side = (value: number | null) =>
    value === null ? (even ? -2 : -1) : even ? Math.max(2, value - (value % 2)) : value;
  return `scale=${side(width)}:${side(height)}:flags=lanczos`;
}

export function ffmpegArgs(
  inPath: string,
  outPath: string,
  format: Format,
  quality: Quality,
  resolution: Resolution,
  width: number | null,
  height: number | null,
): string[] {
  const q = QUALITY[quality];
  const args = [FFMPEG, "-y", "-i", inPath];
  if ((IMAGE_FORMATS as readonly string[]).includes(format)) {
    // Still image out: first frame only (also turns a video into a
    // cover frame). Quality maps to each encoder's own knob.
    args.push("-frames:v", "1");
    switch (format) {
      case "jpg":
        args.push("-c:v", "mjpeg", "-q:v", quality === "高" ? "2" : quality === "中" ? "5" : "10");
        break;
      case "png":
        args.push("-c:v", "png", "-compression_level", quality === "高" ? "9" : quality === "中" ? "6" : "1");
        break;
      case "webp":
        args.push("-c:v", "libwebp", "-quality", quality === "高" ? "90" : quality === "中" ? "75" : "50");
        break;
      case "avif":
        args.push("-c:v", "libaom-av1", "-crf", quality === "高" ? "18" : quality === "中" ? "28" : "38", "-b:v", "0");
        break;
      case "bmp":
        args.push("-c:v", "bmp");
        break;
      default: // tiff
        args.push("-c:v", "tiff");
    }
    const scale = customScale(width, height, false);
    if (scale) args.push("-vf", scale);
  } else if ((VIDEO_FORMATS as readonly string[]).includes(format)) {
    switch (format) {
      case "webm":
        args.push("-c:v", "libvpx-vp9", "-crf", q.crf, "-b:v", "0", "-c:a", "libopus", "-ar", "48000");
        break;
      case "gif": {
        const gifScale = customScale(width, height, false) ?? "scale='min(640,iw)':-2:flags=lanczos";
        args.push("-vf", `fps=15,${gifScale}`, "-c:v", "gif", "-loop", "0");
        break;
      }
      case "ogv":
        args.push("-c:v", "libtheora", "-q:v", "7", "-c:a", "libvorbis");
        break;
      case "wmv":
        args.push("-c:v", "wmv2", "-b:v", q.videoBitrate, "-c:a", "wmav2");
        break;
      case "flv":
        args.push("-c:v", "flv", "-b:v", q.videoBitrate, "-c:a", "libmp3lame");
        break;
      case "mpg":
        args.push("-c:v", "mpeg2video", "-b:v", q.videoBitrate, "-c:a", "mp2");
        break;
      case "avi":
        args.push("-c:v", "mpeg4", "-b:v", q.videoBitrate, "-c:a", "libmp3lame");
        break;
      default: // mp4 mkv mov ts m4v 3gp
        args.push(
          "-c:v", "libx264", "-crf", q.crf, "-preset", "medium",
          "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
        );
        if (format === "mp4" || format === "mov" || format === "m4v") {
          args.push("-movflags", "+faststart");
        }
    }
    // A custom pixel size wins over the resolution preset.
    const scale = customScale(width, height, true);
    const presetHeight = RESOLUTION_HEIGHT[resolution];
    if (format !== "gif" && scale) {
      args.push("-vf", scale);
    } else if (format !== "gif" && presetHeight !== null) {
      args.push("-vf", `scale=-2:'min(${presetHeight},ih)'`);
    }
  } else {
    args.push("-vn");
    const codec: Record<string, string> = {
      mp3: "libmp3lame", wav: "pcm_s16le", flac: "flac", ogg: "libvorbis",
      m4a: "aac", aac: "aac", opus: "libopus", wma: "wmav2", aiff: "pcm_s16be",
    };
    args.push("-c:a", codec[format] ?? "aac");
    if (format === "opus") args.push("-ar", "48000");
    if (["mp3", "ogg", "m4a", "aac", "opus", "wma"].includes(format)) {
      // Per-channel ceilings: libopus rejects >256k on mono, libvorbis
      // rejects 320k on mono (both verified against a mono source).
      const bitrate =
        format === "opus" && quality === "高"
          ? "256k"
          : format === "ogg" && quality === "高"
            ? "192k"
            : q.audioBitrate;
      args.push("-b:a", bitrate);
    }
  }
  args.push(outPath);
  return args;
}

function lastErrorLine(logTail: string): string {
  const lines = logTail.split("\n").map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) =>
    /error|invalid|failed|no such|not found/i.test(l),
  );
  return errorLine ?? lines[lines.length - 1] ?? "未知錯誤";
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async runConvert({ inputBase64, inputExt, format, quality, resolution, width, height }) {
    const dir = "/tmp/ffmpeg-convert";
    mkdirSync(dir, { recursive: true });
    const safeExt = /^[a-z0-9]+$/i.test(inputExt) ? inputExt.toLowerCase() : "dat";
    const inPath = join(dir, `input.${safeExt}`);
    const outPath = join(dir, `output.${format}`);
    try {
      writeFileSync(inPath, Buffer.from(inputBase64, "base64"));
      rmSync(outPath, { force: true });
      const proc = Bun.spawn(ffmpegArgs(inPath, outPath, format, quality, resolution, width, height), {
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), CONVERT_TIMEOUT_SECS * 1000);
      let stderr: string;
      let exitCode: number;
      try {
        [stderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
          new Response(proc.stdout).text(),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (exitCode !== 0 || !existsSync(outPath)) {
        return {
          ok: false,
          error: `轉換失敗：${lastErrorLine(stderr)}`,
          fileSize: null,
          base64: null,
          tooLarge: false,
        };
      }
      const fileSize = statSync(outPath).size;
      if (fileSize > MAX_RETURN_BYTES) {
        return { ok: false, error: null, fileSize, base64: null, tooLarge: true };
      }
      return {
        ok: true,
        error: null,
        fileSize,
        base64: readFileSync(outPath).toString("base64"),
        tooLarge: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知錯誤";
      return { ok: false, error: `轉換失敗：${message}`, fileSize: null, base64: null, tooLarge: false };
    }
  },
});
