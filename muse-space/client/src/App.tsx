// ffmpeg 轉碼器 — port of ~/workspace/ffmpeg-space/index.html:
// 拖放/點選上傳 → 選格式（影片 13 種、音訊 9 種）/畫質/解析度 →
// 上傳進度 → 轉換進度 → 下載成品（手機走系統分享存檔，比照 yt-dlp 空間）。

import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim, bytesToBase64 } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

const VIDEO_FORMATS = [
  "mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "mpg", "ts", "m4v", "3gp", "ogv", "gif",
] as const;
const AUDIO_FORMATS = [
  "mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma", "aiff",
] as const;
type Format = (typeof VIDEO_FORMATS)[number] | (typeof AUDIO_FORMATS)[number];
type Quality = "高" | "中" | "低";
type Resolution = "原始" | "1080p" | "720p" | "480p";
type ConvertResult = ApiResponse<typeof api, "startConvert">;

const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
const CHUNK_BYTES = 2 * 1024 * 1024;

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function chunkToBase64(file: File, start: number, end: number): Promise<string> {
  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  return bytesToBase64(bytes);
}

type Phase = "idle" | "uploading" | "converting" | "done" | "error";

export function App() {
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<Format>("mp4");
  const [quality, setQuality] = useState<Quality>("高");
  const [resolution, setResolution] = useState<Resolution>("原始");
  const [phase, setPhase] = useState<Phase>("idle");
  const [uploadPct, setUploadPct] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ConvertResult | null>(null);
  const [pendingJobId, setPendingJobId] = useState<string | null>(null);
  const [dragover, setDragover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The finished file, fetched as soon as conversion completes so the save
  // tap can act synchronously inside the user gesture (same as yt-dlp 空間:
  // fetching on tap loses the gesture in mobile webviews).
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [prepareState, setPrepareState] = useState<"idle" | "loading" | "ready" | "failed">("idle");

  const isAudio = (AUDIO_FORMATS as readonly string[]).includes(format);
  const busy = phase === "uploading" || phase === "converting";

  const job = useQuery({
    queryKey: ["job", pendingJobId],
    queryFn: () => api.getJob({ jobId: pendingJobId ?? "" }),
    enabled: pendingJobId !== null,
    refetchInterval: (query) =>
      query.state.data?.status === "converting" || query.state.data?.status === "uploading"
        ? 2000
        : false,
  });
  const jobData = pendingJobId !== null ? job.data : undefined;
  const completed = phase === "done" || jobData?.status === "completed";
  const downloadUrl = result?.downloadUrl ?? jobData?.downloadUrl ?? null;
  const downloadFilename = result?.filename ?? jobData?.filename ?? null;
  const downloadSize = result?.fileSize ?? jobData?.fileSize ?? null;

  useEffect(() => {
    if (jobData?.status === "completed") setPhase("done");
    if (jobData?.status === "failed") {
      setPhase("error");
      setError(jobData.message || "轉換失敗");
    }
  }, [jobData?.status, jobData?.message]);

  useEffect(() => {
    if (phase !== "converting") return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  // Prefetch the finished file (up to 64MB; bigger files save through the
  // direct link instead of being held in memory).
  useEffect(() => {
    if (!downloadUrl || (downloadSize !== null && downloadSize > 64 * 1024 * 1024)) {
      setPreparedFile(null);
      setPrepareState("idle");
      return;
    }
    const controller = new AbortController();
    setPreparedFile(null);
    setPrepareState("loading");
    fetch(downloadUrl, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("fetch failed");
        const blob = await res.blob();
        setPreparedFile(
          new File([blob], downloadFilename ?? "converted", {
            type: blob.type || "application/octet-stream",
          }),
        );
        setPrepareState("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setPrepareState("failed");
      });
    return () => controller.abort();
  }, [downloadUrl, downloadFilename, downloadSize]);

  function resetResult() {
    setResult(null);
    setPendingJobId(null);
    setPhase("idle");
    setError("");
  }

  function pickFile(next: File | null) {
    setFile(next);
    resetResult();
    if (next && next.size > MAX_UPLOAD_BYTES) {
      setError(`檔案太大了（${formatSize(next.size)}），上限 128MB`);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    pickFile(event.target.files?.[0] ?? null);
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault();
    setDragover(false);
    pickFile(event.dataTransfer.files?.[0] ?? null);
  }

  const convert = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("請先選擇檔案");
      const { jobId } = await api.createJob({
        filename: file.name,
        fileSize: file.size,
        format,
        quality,
        resolution: isAudio ? "原始" : resolution,
      });
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
      for (let index = 0; index < totalChunks; index++) {
        const dataBase64 = await chunkToBase64(
          file,
          index * CHUNK_BYTES,
          Math.min(file.size, (index + 1) * CHUNK_BYTES),
        );
        await api.appendUploadChunk({ jobId, index, dataBase64 });
        setUploadPct(Math.round(((index + 1) / totalChunks) * 100));
      }
      setPhase("converting");
      return api.startConvert({ jobId, totalChunks });
    },
    onSuccess: (data) => {
      if (data.ok && data.pending && data.jobId) {
        setPendingJobId(data.jobId);
        setError("");
      } else if (data.ok) {
        setResult(data);
        setPhase("done");
        setError("");
      } else {
        setPhase("error");
        setError(data.error ?? "轉換失敗");
      }
    },
    onError: (mutationError) => {
      setPhase("error");
      setError(mutationError instanceof Error ? mutationError.message : "轉換失敗，請再試一次");
    },
  });

  function handleConvert() {
    if (!file) {
      setError("請先選擇檔案");
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`檔案太大了（${formatSize(file.size)}），上限 128MB`);
      return;
    }
    setError("");
    setResult(null);
    setPendingJobId(null);
    setUploadPct(0);
    setPhase("uploading");
    convert.mutate();
  }

  function anchorDownload(target: File) {
    const objectUrl = URL.createObjectURL(target);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = target.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }

  // Save synchronously inside the tap: on touch devices the system share
  // sheet (which offers saving to Files/Downloads) is the reliable path in
  // a webview; elsewhere a plain download link click works.
  function handleSave() {
    if (!preparedFile) return;
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (touch && typeof navigator.canShare === "function" && navigator.canShare({ files: [preparedFile] })) {
      navigator.share({ files: [preparedFile], title: preparedFile.name }).catch((shareError: unknown) => {
        if (shareError instanceof Error && shareError.name === "AbortError") return;
        anchorDownload(preparedFile);
      });
    } else {
      anchorDownload(preparedFile);
    }
  }

  const selectClass =
    "min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2.5 text-base text-[var(--text)] outline-none focus:border-[var(--accent)] disabled:opacity-50";
  const labelClass = "w-24 shrink-0 text-sm text-[var(--text)]";

  const progressPct =
    phase === "uploading"
      ? uploadPct
      : completed
        ? 100
        : jobData
          ? Math.max(2, jobData.progress)
          : null;
  const progressText =
    phase === "uploading"
      ? `上傳中 ${uploadPct}%`
      : completed
        ? "轉換完成"
        : jobData
          ? `${jobData.message}（已等待 ${elapsed} 秒）`
          : `轉換中，已等待 ${elapsed} 秒（大檔案需要較久，請勿關閉頁面）`;

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto max-w-[560px] px-4 pt-5 pb-10">
        <div className="rounded-xl bg-[var(--surface)] p-5 shadow-[0_10px_25px_-5px_rgba(0,0,0,0.3)] sm:p-6">
          {/* 上傳區 */}
          <button
            type="button"
            aria-label="選擇要轉換的檔案"
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setDragover(true);
            }}
            onDragLeave={() => setDragover(false)}
            onDrop={handleDrop}
            className={`block w-full rounded-[10px] border-2 border-dashed px-4 py-8 text-center transition-colors ${
              dragover
                ? "border-[var(--accent)] bg-[var(--surface-alt)]"
                : "border-[var(--border)] hover:border-[var(--accent)] hover:bg-[var(--surface-alt)]"
            }`}
          >
            <span className="block break-all text-base text-[var(--text)]">
              {file ? file.name : "尚未選擇檔案"}
            </span>
            <span className="mt-1 block text-sm text-[var(--dim)]">
              {file ? formatSize(file.size) : "拖放檔案至此，或點選上傳（上限 128MB）"}
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            aria-label="上傳檔案"
            className="hidden"
            onChange={handleFileChange}
          />

          {/* 格式 / 畫質 / 解析度 */}
          <div className="mt-4 flex items-center gap-3">
            <label htmlFor="format" className={labelClass}>
              格式
            </label>
            <select
              id="format"
              value={format}
              onChange={(event) => {
                setFormat(event.target.value as Format);
                resetResult();
              }}
              className={selectClass}
            >
              <optgroup label="影片">
                {VIDEO_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {f.toUpperCase()}
                  </option>
                ))}
              </optgroup>
              <optgroup label="音訊">
                {AUDIO_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {f.toUpperCase()}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <label htmlFor="quality" className={labelClass}>
              畫質
            </label>
            <select
              id="quality"
              value={quality}
              onChange={(event) => setQuality(event.target.value as Quality)}
              className={selectClass}
            >
              <option value="高">高</option>
              <option value="中">中</option>
              <option value="低">低</option>
            </select>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <label
              htmlFor="resolution"
              className={`${labelClass} ${isAudio ? "opacity-50" : ""}`}
            >
              解析度（影片）
            </label>
            <select
              id="resolution"
              value={resolution}
              disabled={isAudio}
              onChange={(event) => setResolution(event.target.value as Resolution)}
              className={selectClass}
            >
              <option value="原始">原始</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="480p">480p</option>
            </select>
          </div>

          <button
            type="button"
            onClick={handleConvert}
            disabled={busy || !file}
            className="mt-5 w-full rounded-lg bg-[var(--accent)] px-6 py-3 text-base font-bold text-[var(--on-accent)] transition-colors hover:enabled:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:bg-[var(--disabled)] disabled:text-[var(--dim)]"
          >
            {phase === "uploading"
              ? "上傳中…"
              : phase === "converting"
                ? "轉換中…"
                : completed
                  ? "轉換完成"
                  : "開始轉換"}
          </button>

          {/* 進度 */}
          {(busy || completed) && (
            <div className="mt-4">
              <div
                role="progressbar"
                aria-label="轉換進度"
                aria-valuenow={progressPct ?? undefined}
                className="h-2.5 w-full overflow-hidden rounded-md bg-[var(--border)]"
              >
                <div
                  className={`h-full bg-[var(--accent)] transition-[width] duration-300 ${
                    progressPct === null ? "animate-pulse motion-reduce:animate-none" : ""
                  }`}
                  style={{ width: `${progressPct ?? 33}%` }}
                />
              </div>
              <div className="mt-1.5 text-right font-mono text-[13px] text-[var(--dim)]">
                {progressText}
              </div>
            </div>
          )}

          {/* 下載成品 */}
          {completed && downloadUrl && prepareState === "ready" && preparedFile && (
            <>
              <button
                type="button"
                onClick={handleSave}
                className="mt-4 block w-full rounded-lg bg-[var(--success)] px-6 py-3 text-center text-base font-bold text-white transition-colors hover:bg-[var(--success-hover)]"
              >
                {`下載 ${downloadFilename ?? "成品"}${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
              </button>
              <a
                href={downloadUrl}
                download={downloadFilename ?? undefined}
                className="mt-2 block py-1 text-center text-sm text-[var(--dim)] underline"
              >
                或點此直接下載
              </a>
            </>
          )}
          {completed && downloadUrl && prepareState === "loading" && (
            <button
              type="button"
              disabled
              className="mt-4 block w-full rounded-lg bg-[var(--success)] px-6 py-3 text-center text-base font-bold text-white opacity-60"
            >
              準備檔案中…
            </button>
          )}
          {completed && downloadUrl && (prepareState === "failed" || prepareState === "idle") && (
            <a
              href={downloadUrl}
              download={downloadFilename ?? undefined}
              className="mt-4 block w-full rounded-lg bg-[var(--success)] px-6 py-3 text-center text-base font-bold text-white transition-colors hover:bg-[var(--success-hover)]"
            >
              {`下載 ${downloadFilename ?? "成品"}${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
            </a>
          )}

          <p className="mt-4 text-center text-[13px] leading-relaxed text-[var(--dim)]">
            上傳檔與成品會在 15 分鐘後自動刪除，不會留在伺服器——
            不用把檔案交給可能偷偷備份的第三方轉檔網站。請在時限內下載成品。
          </p>

          {/* 錯誤 */}
          {error && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] p-3 text-center text-sm break-all text-[var(--error)]"
            >
              {error}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
