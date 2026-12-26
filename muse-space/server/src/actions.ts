// 媒體轉碼器 actions — the ~/workspace/ffmpeg-space program (上傳檔案、
// 選格式/畫質/解析度、ffmpeg 轉檔、進度、下載成品) as typed actions.
//
// Uploads arrive as base64 chunks (appendUploadChunk) and are assembled
// into ctx.blobs by startConvert. Small inputs convert synchronously in
// the privileged handler (server/src/privileged.ts runs the system
// ffmpeg); large inputs, or outputs too big to return through the
// privileged response, hand off to a background agent that downloads the
// input blob on the host, runs the same ffmpeg command, reports real
// progress, and delivers the finished file back in chunks — the same
// pattern as the yt-dlp 下載器 space.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, lt, ne, or } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const VIDEO_FORMATS = [
  "mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "mpg", "ts", "m4v", "3gp", "ogv", "gif",
] as const;
const AUDIO_FORMATS = [
  "mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma", "aiff",
] as const;
const IMAGE_FORMATS = ["png", "jpg", "webp", "bmp", "tiff", "avif"] as const;
const ALL_FORMATS = [...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS] as const;
type Format = (typeof ALL_FORMATS)[number];
type Quality = "高" | "中" | "低";
type Resolution = "原始" | "1080p" | "720p" | "480p";

const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
// Uploaded inputs, finished outputs and job rows are deleted 15 minutes
// after the job last changed state, so nothing lingers on the server.
const RETENTION_MS = 15 * 60 * 1000;
// An uploading/converting job with no progress for this long is dead
// (page closed mid-upload, background agent session recycled). Upload
// chunks and agent progress reports touch updatedAt as they arrive, so
// 20 minutes of silence is not a slow conversion. Marking it failed
// matters now that the client persists and restores the job id: a stuck
// job must not lock the restored page in "轉換中" forever.
const STALE_JOB_MS = 20 * 60 * 1000;
const STALE_MESSAGE = "轉換中斷或逾時，請重新選擇檔案再試一次";
// Inputs up to this size convert in the privileged handler; the base64
// round trip (input + output) stays under the daemon's truncation limit.
const DIRECT_MAX_INPUT_BYTES = 6_000_000;

const CONTENT_TYPES: Record<Format, string> = {
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mov: "video/quicktime",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  mpg: "video/mpeg",
  ts: "video/mp2t",
  m4v: "video/x-m4v",
  "3gp": "video/3gpp",
  ogv: "video/ogg",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  opus: "audio/opus",
  wma: "audio/x-ms-wma",
  aiff: "audio/aiff",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  avif: "image/avif",
};

// Ported from ~/workspace/ffmpeg-space/server.py build_ffmpeg_args, with
// the fixes noted in privileged.ts. This copy builds the shell command
// for the background agent; keep it in sync with privileged.ts.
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

function ffmpegArgs(
  inPath: string,
  outPath: string,
  format: Format,
  quality: Quality,
  resolution: Resolution,
  width: number | null,
  height: number | null,
): string[] {
  const q = QUALITY[quality];
  const args = ["/usr/bin/ffmpeg", "-y", "-i", inPath];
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function inputExt(filename: string): string {
  const ext = filename.split(".").pop() ?? "";
  return /^[a-z0-9]{1,10}$/i.test(ext) ? ext.toLowerCase() : "dat";
}

function outputFilename(inputName: string, format: Format): string {
  const base = inputName
    .replace(/\.[^.]*$/, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .trim()
    .slice(0, 120);
  return `${base || "converted"}.${format}`;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

type Job = typeof schema.jobs.$inferSelect;

// Stable identity of whoever is calling, for latest-job recovery: a job
// is only handed back to the person who created it (or the space owner,
// for jobs created before this was recorded). Share-link guests have no
// per-person identity here, so they recover from browser storage only —
// returning "the latest job" to them would leak someone else's file.
function viewerKey(ctx: Ctx): string | null {
  const viewer = ctx.viewer;
  if (!viewer) return null;
  if (viewer.source === "peer") return `peer:${viewer.museId}`;
  if (viewer.source === "local") {
    return viewer.onBehalfOf ? `peer:${viewer.onBehalfOf.museId}` : `local:${viewer.userId}`;
  }
  return null;
}

// Sweep dead and expired jobs. First, an uploading/converting job silent
// for over 20 minutes is marked failed (not deleted) so a page that
// restored its job id sees a retryable failure instead of polling a
// corpse forever. Then every finished/failed job untouched for over 15
// minutes is deleted with its input blob, output blob and leftover
// chunks. Active uploads/conversions keep updatedAt fresh (chunk and
// progress calls touch it), so they are never swept mid-flight.
async function cleanupExpiredJobs(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const stale = await db
    .select()
    .from(schema.jobs)
    .where(
      and(
        or(eq(schema.jobs.status, "uploading"), eq(schema.jobs.status, "converting")),
        lt(schema.jobs.updatedAt, new Date(Date.now() - STALE_JOB_MS)),
      ),
    );
  for (const job of stale) {
    if (job.inputBlobKey) await ctx.blobs.delete(job.inputBlobKey).catch(() => {});
    await db.batch([
      db
        .update(schema.jobs)
        .set({ status: "failed", message: STALE_MESSAGE, inputBlobKey: null, updatedAt: new Date() })
        .where(eq(schema.jobs.id, job.id)),
      db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id)),
    ]);
  }
  const cutoff = new Date(Date.now() - RETENTION_MS);
  const expired = await db
    .select()
    .from(schema.jobs)
    .where(
      and(
        ne(schema.jobs.status, "uploading"),
        ne(schema.jobs.status, "converting"),
        lt(schema.jobs.updatedAt, cutoff),
      ),
    );
  for (const job of expired) {
    if (job.inputBlobKey) await ctx.blobs.delete(job.inputBlobKey).catch(() => {});
    if (job.blobKey) await ctx.blobs.delete(job.blobKey).catch(() => {});
    await db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id));
    await db.delete(schema.jobs).where(eq(schema.jobs.id, job.id));
  }
  if (stale.length > 0 || expired.length > 0) ctx.invalidateQueries();
  return expired.length;
}

// Everything a restored page needs to rebuild the form and the download
// button from just a job id (or from the latest-job recovery).
const jobSnapshotSchema = z.object({
  jobId: z.string(),
  status: z.enum(["uploading", "converting", "completed", "failed"]),
  progress: z.number(),
  message: z.string(),
  downloadUrl: z.string().nullable(),
  filename: z.string().nullable(),
  fileSize: z.number().nullable(),
  inputName: z.string(),
  format: z.enum(ALL_FORMATS),
  quality: z.enum(["高", "中", "低"]),
  resolution: z.enum(["原始", "1080p", "720p", "480p"]),
  width: z.number().nullable(),
  height: z.number().nullable(),
  startedAtMs: z.number(),
});

async function jobSnapshot(ctx: Ctx, job: Job): Promise<z.infer<typeof jobSnapshotSchema>> {
  return {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    downloadUrl: job.blobKey ? await ctx.blobs.getUrl(job.blobKey) : null,
    filename: job.filename,
    fileSize: job.fileSize,
    inputName: job.inputName,
    format: job.format as Format,
    quality: job.quality as Quality,
    resolution: job.resolution as Resolution,
    width: job.width,
    height: job.height,
    startedAtMs: job.createdAt.getTime(),
  };
}

async function startAgentConvert(ctx: Ctx, job: Job, inputBlobKey: string) {
  const format = job.format as Format;
  const filename = outputFilename(job.inputName, format);
  const ext = inputExt(job.inputName);
  const dir = `~/workspace/ffmpeg-space/jobs/${job.id}`;
  const inPath = `${dir}/input.${ext}`;
  const outPath = `${dir}/output.${format}`;
  const command = ffmpegArgs(inPath, outPath, format, job.quality as Quality, job.resolution as Resolution, job.width, job.height)
    .map(shellQuote)
    .join(" ");
  const inputUrl = await ctx.blobs.getUrl(inputBlobKey, { expiresInSeconds: 6 * 60 * 60 });
  const message = [
    `Convert a media file for the 媒體轉碼器 space (slug: ${ctx.slug}) and deliver the result back through its actions. Work efficiently; do not ask the user anything.`,
    ``,
    `1. Download the uploaded input: mkdir -p ${dir} && curl -fsSL -o ${inPath} ${shellQuote(inputUrl)}`,
    `2. Get its duration in seconds: /usr/bin/ffprobe -v error -show_entries format=duration -of csv=p=0 ${inPath}`,
    `3. Run exactly this conversion in the background, redirecting stderr to ${dir}/ffmpeg.log: ${command}`,
    `   While it runs, every ~20 seconds read the last time=HH:MM:SS.ss value from the log, compute percent = elapsed/duration*100 (cap at 99), and call artifact action updateJobProgress on slug ${ctx.slug} with {"jobId":"${job.id}","progress":<percent>,"message":"轉換中 <percent>%"}. Skip progress calls if it finishes quickly or the duration is unavailable (still image).`,
    `4. If ffmpeg exits non-zero, call action failJob with {"jobId":"${job.id}","message":"轉換失敗：<last error line from the log>"} and stop.`,
    `5. On success, split the output into 8MB pieces: cd ${dir} && split -b 8M output.${format} part-  (pieces are named part-aa, part-ab, ... in order).`,
    `6. For each piece in order, call action appendJobChunk with {"jobId":"${job.id}","index":<0-based index>,"totalChunks":<piece count>,"dataBase64":{"$file":"/home/hatch/workspace/ffmpeg-space/jobs/${job.id}/<piece name>"}}.`,
    `7. Call action completeJob with {"jobId":"${job.id}","totalChunks":<piece count>,"filename":${JSON.stringify(filename)},"ext":"${format}"}.`,
    `8. Delete ${dir}, then stop. Do not message the user; the space UI shows progress and the finished download.`,
  ].join("\n");
  const spawned = await ctx.agent.spawnTask(message, { dedupeKey: `ffmpeg-${job.id}` });
  const db = ctx.db<typeof schema>();
  if (!spawned.ok) {
    await db
      .update(schema.jobs)
      .set({ status: "failed", message: "無法啟動背景轉換", updatedAt: new Date() })
      .where(eq(schema.jobs.id, job.id));
    return {
      ok: false, pending: false, jobId: job.id,
      error: "背景轉換啟動失敗，請再試一次",
      downloadUrl: null, filename: null, fileSize: null,
    };
  }
  await db
    .update(schema.jobs)
    .set({ status: "converting", progress: 0, message: "大檔案背景轉換中", filename, updatedAt: new Date() })
    .where(eq(schema.jobs.id, job.id));
  ctx.invalidateQueries();
  return {
    ok: true, pending: true, jobId: job.id, error: null,
    downloadUrl: null, filename, fileSize: null,
  };
}

const convertResult = z.object({
  ok: z.boolean(),
  pending: z.boolean(),
  jobId: z.string().nullable(),
  error: z.string().nullable(),
  downloadUrl: z.string().nullable(),
  filename: z.string().nullable(),
  fileSize: z.number().nullable(),
});

export const Actions = {
  createJob: defineAction({
    description: "建立轉檔作業（檔名、大小、輸出格式、畫質、解析度、自訂像素寬高），回傳 jobId 供分段上傳。",
    request: z.object({
      filename: z.string().trim().min(1, "請選擇檔案").max(300),
      fileSize: z.number().int().positive().max(MAX_UPLOAD_BYTES),
      format: z.enum(ALL_FORMATS),
      quality: z.enum(["高", "中", "低"]),
      resolution: z.enum(["原始", "1080p", "720p", "480p"]),
      width: z.number().int().min(1).max(8192).nullable(),
      height: z.number().int().min(1).max(8192).nullable(),
    }),
    response: z.object({ jobId: z.string() }),
    async handler(ctx, args) {
      await cleanupExpiredJobs(ctx);
      const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await ctx.db<typeof schema>().insert(schema.jobs).values({
        id: jobId,
        viewerKey: viewerKey(ctx),
        inputName: args.filename,
        format: args.format,
        quality: args.quality,
        resolution: args.resolution,
        width: args.width,
        height: args.height,
        status: "uploading",
        progress: 0,
        message: "上傳中",
      });
      return { jobId };
    },
  }),

  appendUploadChunk: defineAction({
    description: "接收上傳檔案的一段 base64 切片（每段至多約 2MB 原始資料）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      index: z.number().int().min(0).max(10000),
      dataBase64: z.string().min(1).max(4_000_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.jobChunks)
        .values({ jobId: args.jobId, chunkIndex: args.index, data: args.dataBase64 })
        .onConflictDoUpdate({
          target: [schema.jobChunks.jobId, schema.jobChunks.chunkIndex],
          set: { data: args.dataBase64 },
        });
      // Keep the job alive while chunks are still arriving.
      await db
        .update(schema.jobs)
        .set({ updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      return { ok: true };
    },
  }),

  startConvert: defineAction({
    description:
      "組裝上傳完成的檔案並開始轉檔：小檔直接轉完回傳下載連結，大檔改背景轉換並回報 pending。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      totalChunks: z.number().int().min(1).max(10000),
    }),
    response: convertResult,
    privileged: [privileged.runConvert],
    async handler(ctx, args): Promise<z.infer<typeof convertResult>> {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) {
        return {
          ok: false, pending: false, jobId: null, error: "找不到此作業",
          downloadUrl: null, filename: null, fileSize: null,
        };
      }
      const fail = async (error: string) => {
        await db
          .update(schema.jobs)
          .set({ status: "failed", message: error, updatedAt: new Date() })
          .where(eq(schema.jobs.id, job.id));
        await db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id));
        ctx.invalidateQueries();
        return {
          ok: false, pending: false, jobId: job.id, error,
          downloadUrl: null, filename: null, fileSize: null,
        };
      };
      const chunks = await db
        .select()
        .from(schema.jobChunks)
        .where(eq(schema.jobChunks.jobId, job.id))
        .orderBy(asc(schema.jobChunks.chunkIndex));
      if (chunks.length !== args.totalChunks) {
        return fail("上傳不完整，請重新選擇檔案再試一次");
      }
      const parts = chunks.map((chunk) => base64ToBytes(chunk.data));
      const inputSize = parts.reduce((sum, part) => sum + part.byteLength, 0);
      if (inputSize === 0 || inputSize > MAX_UPLOAD_BYTES) {
        return fail("檔案大小不支援（上限 128MB）");
      }
      const inputBytes = new Uint8Array(inputSize);
      let offset = 0;
      for (const part of parts) {
        inputBytes.set(part, offset);
        offset += part.byteLength;
      }
      const format = job.format as Format;
      const inputBlobKey = `inputs/${job.id}.${inputExt(job.inputName)}`;
      await ctx.blobs.put(inputBlobKey, inputBytes, { contentType: "application/octet-stream" });
      await db.batch([
        db
          .update(schema.jobs)
          .set({ status: "converting", progress: 0, message: "轉換中", inputBlobKey, updatedAt: new Date() })
          .where(eq(schema.jobs.id, job.id)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, job.id)),
      ]);
      ctx.invalidateQueries();

      if (inputSize > DIRECT_MAX_INPUT_BYTES) {
        return startAgentConvert(ctx, job, inputBlobKey);
      }
      let result;
      try {
        result = await ctx.executePrivileged(privileged.runConvert, {
          inputBase64: bytesToBase64(inputBytes),
          inputExt: inputExt(job.inputName),
          format,
          quality: job.quality as Quality,
          resolution: job.resolution as Resolution,
          width: job.width,
          height: job.height,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "未知錯誤";
        if (/truncated/i.test(message)) {
          return startAgentConvert(ctx, job, inputBlobKey);
        }
        await ctx.blobs.delete(inputBlobKey).catch(() => {});
        return fail(`轉換失敗：${message}`);
      }
      if (result.tooLarge) {
        return startAgentConvert(ctx, job, inputBlobKey);
      }
      if (!result.ok || result.base64 === null || result.fileSize === null) {
        await ctx.blobs.delete(inputBlobKey).catch(() => {});
        return fail(result.error ?? "轉換失敗");
      }
      const blobKey = `downloads/${job.id}.${format}`;
      await ctx.blobs.put(blobKey, base64ToBytes(result.base64), {
        contentType: CONTENT_TYPES[format],
      });
      await ctx.blobs.delete(inputBlobKey).catch(() => {});
      const filename = outputFilename(job.inputName, format);
      await db
        .update(schema.jobs)
        .set({
          status: "completed", progress: 100, message: "轉換完成",
          blobKey, filename, fileSize: result.fileSize, inputBlobKey: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, job.id));
      ctx.invalidateQueries();
      return {
        ok: true, pending: false, jobId: job.id, error: null,
        downloadUrl: await ctx.blobs.getUrl(blobKey),
        filename, fileSize: result.fileSize,
      };
    },
  }),

  getJob: defineAction({
    description:
      "查詢轉檔作業的狀態、進度、原始檔名與轉換選項；完成時附上成品下載連結，讓重載後的頁面恢復狀態。",
    request: z.object({ jobId: z.string().min(1).max(64) }),
    response: z.object({
      found: z.boolean(),
      job: jobSnapshotSchema.nullable(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      // Cleanup first: it marks a long-silent job failed and deletes
      // expired ones, so the snapshot below is already the truth a
      // restored page should show.
      await cleanupExpiredJobs(ctx);
      const [job] = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, args.jobId));
      if (!job) {
        return {
          found: false,
          job: null,
          message: "找不到此作業，或檔案已超過 15 分鐘自動刪除",
        };
      }
      return { found: true, job: await jobSnapshot(ctx, job), message: job.message };
    },
  }),

  getLatestJob: defineAction({
    description:
      "回傳呼叫者自己最近一個轉檔任務（檔名、選項、狀態、完成檔案連結），讓遺失本地狀態的頁面接回來；不回傳別人的任務。",
    request: z.object({}),
    response: z.object({ job: jobSnapshotSchema.nullable() }),
    async handler(ctx) {
      // The latest job reveals what was converted and hands out the
      // finished file, so it goes only to its creator. The owner also
      // gets jobs recorded before creator identity existed. Guests of a
      // shared copy recover from their browser storage instead.
      const key = viewerKey(ctx);
      if (key === null && !ctx.viewer?.isOwner) return { job: null };
      await cleanupExpiredJobs(ctx);
      const db = ctx.db<typeof schema>();
      const [job] =
        key !== null
          ? await db
              .select()
              .from(schema.jobs)
              .where(eq(schema.jobs.viewerKey, key))
              .orderBy(desc(schema.jobs.createdAt))
              .limit(1)
          : await db.select().from(schema.jobs).orderBy(desc(schema.jobs.createdAt)).limit(1);
      if (!job) return { job: null };
      return { job: await jobSnapshot(ctx, job) };
    },
  }),

  updateJobProgress: defineAction({
    description: "背景轉換 agent 回報進度百分比與訊息，供媒體轉碼器 UI 顯示。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      progress: z.number().min(0).max(100),
      message: z.string().max(500),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .update(schema.jobs)
        .set({ progress: args.progress, message: args.message, updatedAt: new Date() })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  appendJobChunk: defineAction({
    description: "背景轉換 agent 分段傳回成品檔案的 base64 切片（每段至多約 8MB）。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      index: z.number().int().min(0).max(10000),
      totalChunks: z.number().int().min(1).max(10000),
      dataBase64: z.string().min(1),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.jobChunks)
        .values({ jobId: args.jobId, chunkIndex: args.index, data: args.dataBase64 })
        .onConflictDoUpdate({
          target: [schema.jobChunks.jobId, schema.jobChunks.chunkIndex],
          set: { data: args.dataBase64 },
        });
      await db
        .update(schema.jobs)
        .set({
          progress: 90 + (9 * (args.index + 1)) / args.totalChunks,
          message: `傳送檔案中 ${args.index + 1}/${args.totalChunks}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completeJob: defineAction({
    description: "背景轉換 agent 傳完所有切片後呼叫：組裝成品存入 blob 並標記作業完成。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      totalChunks: z.number().int().min(1).max(10000),
      filename: z.string().min(1).max(300),
      ext: z.enum(ALL_FORMATS),
    }),
    response: z.object({ ok: z.boolean(), fileSize: z.number().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const chunks = await db
        .select()
        .from(schema.jobChunks)
        .where(eq(schema.jobChunks.jobId, args.jobId))
        .orderBy(asc(schema.jobChunks.chunkIndex));
      if (chunks.length !== args.totalChunks) {
        return { ok: false, fileSize: null };
      }
      const parts = chunks.map((chunk) => base64ToBytes(chunk.data));
      const fileSize = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(fileSize);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      const blobKey = `downloads/${args.jobId}.${args.ext}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: CONTENT_TYPES[args.ext] });
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (job?.inputBlobKey) {
        await ctx.blobs.delete(job.inputBlobKey).catch(() => {});
      }
      await db.batch([
        db
          .update(schema.jobs)
          .set({
            status: "completed", progress: 100, message: "轉換完成",
            blobKey, filename: args.filename, fileSize, inputBlobKey: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.jobs.id, args.jobId)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, args.jobId)),
      ]);
      ctx.invalidateQueries();
      return { ok: true, fileSize };
    },
  }),

  failJob: defineAction({
    description: "背景轉換 agent 回報轉換失敗與原因。",
    request: z.object({
      jobId: z.string().min(1).max(64),
      message: z.string().min(1).max(1000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (job?.inputBlobKey) {
        await ctx.blobs.delete(job.inputBlobKey).catch(() => {});
      }
      await db.batch([
        db
          .update(schema.jobs)
          .set({ status: "failed", message: args.message, inputBlobKey: null, updatedAt: new Date() })
          .where(eq(schema.jobs.id, args.jobId)),
        db.delete(schema.jobChunks).where(eq(schema.jobChunks.jobId, args.jobId)),
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cleanupExpired: defineAction({
    description: "刪除超過 15 分鐘未更新的轉檔作業，包含上傳檔、成品與紀錄（排程每 5 分鐘自動執行）。",
    request: z.object({}),
    response: z.object({ deleted: z.number() }),
    async handler(ctx) {
      return { deleted: await cleanupExpiredJobs(ctx) };
    },
  }),
} satisfies ActionsModule;
