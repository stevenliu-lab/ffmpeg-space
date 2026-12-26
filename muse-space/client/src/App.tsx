// 媒體轉碼器 — port of ~/workspace/ffmpeg-space/index.html:
// 拖放/點選上傳 → 選格式（影片 13 種、圖片 6 種、音訊 9 種）/畫質/解析度/
// 自訂像素寬高 →
// 上傳進度 → 轉換進度 → 下載成品（手機走系統分享存檔，比照 yt-dlp 空間）。
//
// 成品存到裝置後立刻呼叫 deleteJob 刪掉伺服器暫存，不等 15 分鐘；
// 15 分鐘自動刪除只作沒下載時的備援。直接連結下載（大檔）無法偵測
// 下載完成，改顯示「已下載完成，刪除暫存」按鈕讓使用者取走後立刻刪。
//
// 畫面狀態持久化：格式、畫質、解析度、原始檔名、任務編號存在
// localStorage，頁面重新載入、切換 App、離開再回來都會恢復並繼續輪詢
// getJob，完成後下載按鈕還在。localStorage 被清掉時，改向伺服器問自己
// 最近一個任務（getLatestJob，只回給建立者本人）接回來。檔案本身無法持久
// 保存，重載後要重新轉換需重新選擇檔案。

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
const IMAGE_FORMATS = ["png", "jpg", "webp", "bmp", "tiff", "avif"] as const;
type Format =
  | (typeof VIDEO_FORMATS)[number]
  | (typeof AUDIO_FORMATS)[number]
  | (typeof IMAGE_FORMATS)[number];
type Quality = "高" | "中" | "低";
type Resolution = "原始" | "1080p" | "720p" | "480p";
type ConvertResult = ApiResponse<typeof api, "startConvert">;

const ALL_FORMATS: readonly string[] = [...VIDEO_FORMATS, ...IMAGE_FORMATS, ...AUDIO_FORMATS];
const QUALITIES: Quality[] = ["高", "中", "低"];
const RESOLUTIONS: Resolution[] = ["原始", "1080p", "720p", "480p"];

type PersistedState = {
  format: Format;
  quality: Quality;
  resolution: Resolution;
  // Custom pixel size as typed ("" = not filled in).
  width: string;
  height: string;
  inputName: string | null;
  jobId: string | null;
  // Per-job token authorizing deleteJob after a reload.
  deleteToken: string | null;
  // A job the user cleared (or that expired) must not be resurrected by
  // the server-side latest-job recovery on the next load.
  dismissedJobId: string | null;
};

const STORAGE_KEY = "ffmpeg-converter-state-v1";

function loadPersistedState(): PersistedState {
  const fallback: PersistedState = {
    format: "mp4",
    quality: "高",
    resolution: "原始",
    width: "",
    height: "",
    inputName: null,
    jobId: null,
    deleteToken: null,
    dismissedJobId: null,
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      format: ALL_FORMATS.includes(parsed.format as string)
        ? (parsed.format as Format)
        : "mp4",
      quality: QUALITIES.includes(parsed.quality as Quality)
        ? (parsed.quality as Quality)
        : "高",
      resolution: RESOLUTIONS.includes(parsed.resolution as Resolution)
        ? (parsed.resolution as Resolution)
        : "原始",
      width: typeof parsed.width === "string" && /^\d{1,4}$/.test(parsed.width) ? parsed.width : "",
      height:
        typeof parsed.height === "string" && /^\d{1,4}$/.test(parsed.height) ? parsed.height : "",
      inputName:
        typeof parsed.inputName === "string" && parsed.inputName ? parsed.inputName : null,
      jobId: typeof parsed.jobId === "string" && parsed.jobId ? parsed.jobId : null,
      deleteToken:
        typeof parsed.deleteToken === "string" && parsed.deleteToken ? parsed.deleteToken : null,
      dismissedJobId:
        typeof parsed.dismissedJobId === "string" && parsed.dismissedJobId
          ? parsed.dismissedJobId
          : null,
    };
  } catch {
    return fallback;
  }
}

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
  // Read once on mount; every change below is written back by the persist
  // effect, so a reload / app switch restores exactly where the user left.
  const [restored] = useState<PersistedState>(loadPersistedState);
  const [file, setFile] = useState<File | null>(null);
  const [inputName, setInputName] = useState<string | null>(restored.inputName);
  const [format, setFormat] = useState<Format>(restored.format);
  const [quality, setQuality] = useState<Quality>(restored.quality);
  const [resolution, setResolution] = useState<Resolution>(restored.resolution);
  const [width, setWidth] = useState(restored.width);
  const [height, setHeight] = useState(restored.height);
  const [phase, setPhase] = useState<Phase>("idle");
  const [uploadPct, setUploadPct] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ConvertResult | null>(null);
  const [pendingJobId, setPendingJobId] = useState<string | null>(restored.jobId);
  const [deleteToken, setDeleteToken] = useState<string | null>(restored.deleteToken);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(restored.dismissedJobId);
  const [dragover, setDragover] = useState(false);
  // True once the server copy has been deleted after the user took the
  // file; the in-memory preparedFile stays saveable either way.
  const [serverDeleted, setServerDeleted] = useState(false);
  // A direct-link download was started; offer the delete button, since
  // the page cannot observe that download finishing.
  const [directDownloadStarted, setDirectDownloadStarted] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Once the user touches the form, a late latest-job recovery must not
  // overwrite what they picked.
  const interactedRef = useRef(false);
  const adoptedLatestRef = useRef(false);
  const syncedJobRef = useRef<string | null>(null);
  // True only while this page session is uploading chunks. A restored job
  // still in "uploading" without it means the page died mid-upload and
  // the file is gone, so it can never finish.
  const activeUploadRef = useRef(false);
  // Set synchronously when the server copy is being deleted after a
  // save, so the prefetch effect does not throw away the in-memory
  // file when the download URL disappears with the job.
  const keepPreparedRef = useRef(false);

  // Persist form + job state on every change.
  useEffect(() => {
    try {
      const state: PersistedState = {
        format,
        quality,
        resolution,
        width,
        height,
        inputName,
        jobId: pendingJobId,
        deleteToken,
        dismissedJobId,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable (private mode / cleared): the server-side
      // latest-job recovery below is the fallback.
    }
  }, [format, quality, resolution, width, height, inputName, pendingJobId, deleteToken, dismissedJobId]);
  // The finished file, fetched as soon as conversion completes so the save
  // tap can act synchronously inside the user gesture (same as yt-dlp 空間:
  // fetching on tap loses the gesture in mobile webviews).
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [prepareState, setPrepareState] = useState<"idle" | "loading" | "ready" | "failed">("idle");

  const isAudio = (AUDIO_FORMATS as readonly string[]).includes(format);
  const isImage = (IMAGE_FORMATS as readonly string[]).includes(format);
  const busy = phase === "uploading" || phase === "converting";

  const job = useQuery({
    queryKey: ["job", pendingJobId],
    queryFn: () => api.getJob({ jobId: pendingJobId ?? "" }),
    enabled: pendingJobId !== null,
    // Poll until a terminal state. This resumes automatically after a
    // reload because pendingJobId is restored from localStorage; polling
    // also runs before the first response lands (data still undefined).
    refetchInterval: (query) => {
      const status = query.state.data?.job?.status;
      return status === "completed" || status === "failed" || query.state.data?.found === false
        ? false
        : 2000;
    },
    refetchOnWindowFocus: true,
  });
  const jobData = pendingJobId !== null ? (job.data?.job ?? undefined) : undefined;
  const jobGone = pendingJobId !== null && job.data?.found === false;
  const completed = phase === "done" || jobData?.status === "completed";
  const downloadUrl = result?.downloadUrl ?? jobData?.downloadUrl ?? null;
  const downloadFilename = result?.filename ?? jobData?.filename ?? null;
  const downloadSize = result?.fileSize ?? jobData?.fileSize ?? null;
  const refetchJob = job.refetch;

  // Returning from another app: timers may have been throttled while
  // away, so refresh the job state immediately when the page is visible.
  useEffect(() => {
    if (pendingJobId === null) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetchJob();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [pendingJobId, refetchJob]);

  // Server-side recovery: no persisted job id (storage cleared, new
  // device, or the page died before createJob returned the id) — adopt
  // the most recent job and rebuild the form from it.
  const latestJob = useQuery({
    queryKey: ["latestJob"],
    queryFn: () => api.getLatestJob({}),
    enabled: restored.jobId === null,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const recovered = latestJob.data?.job;
    if (!recovered || adoptedLatestRef.current || interactedRef.current) return;
    if (recovered.jobId === dismissedJobId) return;
    adoptedLatestRef.current = true;
    setFormat(recovered.format);
    setQuality(recovered.quality);
    setResolution(recovered.resolution);
    setWidth(recovered.width?.toString() ?? "");
    setHeight(recovered.height?.toString() ?? "");
    setInputName(recovered.inputName);
    setPendingJobId(recovered.jobId);
    setDeleteToken(recovered.deleteToken);
  }, [latestJob.data, dismissedJobId]);

  // A restored job id alone is enough to rebuild the form from the
  // server's copy of the job (once per job, never overwriting picks).
  useEffect(() => {
    if (!jobData || pendingJobId === null || syncedJobRef.current === pendingJobId) return;
    if (interactedRef.current) return;
    syncedJobRef.current = pendingJobId;
    setFormat(jobData.format);
    setQuality(jobData.quality);
    setResolution(jobData.resolution);
    setWidth(jobData.width?.toString() ?? "");
    setHeight(jobData.height?.toString() ?? "");
    setInputName(jobData.inputName);
  }, [jobData, pendingJobId]);

  // Drive the phase from the server's job state so a restored page shows
  // converting / completed / failed exactly as if it never left.
  useEffect(() => {
    if (jobGone && pendingJobId !== null) {
      // Expired or deleted: drop it (remembered as dismissed) instead of
      // resurrecting the same error on every load.
      setDismissedJobId(pendingJobId);
      setPendingJobId(null);
      setResult(null);
      setPhase("error");
      setError(job.data?.message || "找不到此作業（可能已下載刪除，或超過 15 分鐘自動刪除）");
      return;
    }
    if (!jobData) return;
    if (jobData.status === "completed") {
      setPhase((prev) => (prev === "uploading" ? prev : "done"));
    } else if (jobData.status === "failed") {
      // While a retry is uploading, the previous job's failure must not
      // stomp the new attempt's phase.
      if (activeUploadRef.current) return;
      setPhase("error");
      setError(jobData.message || "轉換失敗");
    } else if (jobData.status === "converting") {
      setPhase((prev) => (prev === "uploading" || prev === "converting" ? prev : "converting"));
    } else if (jobData.status === "uploading" && !activeUploadRef.current) {
      // Restored mid-upload: the file only existed in the dead page, so
      // this job can never finish. Fail it here and let the user retry
      // instead of polling "上傳中" until the server stale timeout.
      if (pendingJobId !== null) setDismissedJobId(pendingJobId);
      setPendingJobId(null);
      setResult(null);
      setPhase("error");
      setError("上傳中斷，請重新選擇檔案再試一次");
    }
  }, [jobData, jobGone, job.data?.message, pendingJobId]);

  const startedAtMs = jobData?.startedAtMs ?? null;
  useEffect(() => {
    if (phase !== "converting") return;
    const started = startedAtMs ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [phase, startedAtMs]);

  // Prefetch the finished file (up to 64MB; bigger files save through the
  // direct link instead of being held in memory).
  useEffect(() => {
    if (!downloadUrl || (downloadSize !== null && downloadSize > 64 * 1024 * 1024)) {
      // After a save the server copy is deleted and the URL vanishes,
      // but the bytes already in memory stay available for re-saving.
      if (!keepPreparedRef.current) {
        setPreparedFile(null);
        setPrepareState("idle");
      }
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
    // Remember the cleared job so latest-job recovery does not bring it
    // back on the next load, and delete its server-side temp files now
    // instead of leaving them for the 15-minute sweep.
    if (pendingJobId !== null) {
      setDismissedJobId(pendingJobId);
      void api.deleteJob({ jobId: pendingJobId, deleteToken }).catch(() => {});
    }
    setDeleteToken(null);
    keepPreparedRef.current = false;
    setServerDeleted(false);
    setDirectDownloadStarted(false);
    setResult(null);
    setPendingJobId(null);
    setPhase("idle");
    setError("");
  }

  // The user has taken the finished file: delete the server copy right
  // away. Stop polling first so the deleted job is not reported back as
  // "not found"; the in-memory file remains for re-saving.
  function deleteServerCopy() {
    const jobId = pendingJobId ?? result?.jobId ?? null;
    if (jobId === null || serverDeleted) return;
    keepPreparedRef.current = true;
    setDismissedJobId(jobId);
    setPendingJobId(null);
    setDirectDownloadStarted(false);
    api
      .deleteJob({ jobId, deleteToken })
      .then((res) => {
        if (res.deleted) {
          setServerDeleted(true);
          setDeleteToken(null);
        } else {
          setError("伺服器暫存刪除失敗，將在 15 分鐘後自動刪除");
        }
      })
      .catch(() => setError("伺服器暫存刪除失敗，將在 15 分鐘後自動刪除"));
  }

  function pickFile(next: File | null) {
    interactedRef.current = true;
    setFile(next);
    if (next) setInputName(next.name);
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

  // "" = leave that side alone; undefined = typed something invalid.
  function parsePixel(value: string): number | null | undefined {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return parsed >= 1 && parsed <= 8192 ? parsed : undefined;
  }

  const convert = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("請先選擇檔案");
      const { jobId, deleteToken: newDeleteToken } = await api.createJob({
        filename: file.name,
        fileSize: file.size,
        format,
        quality,
        resolution: isAudio || isImage ? "原始" : resolution,
        width: isAudio ? null : (parsePixel(width) ?? null),
        height: isAudio ? null : (parsePixel(height) ?? null),
      });
      // Persist the job id the moment it exists, before uploading: if
      // the page dies from here on, the restored page keeps polling
      // this job and the finished download button survives.
      setPendingJobId(jobId);
      setDeleteToken(newDeleteToken);
      setDismissedJobId(null);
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
    onSettled: () => {
      activeUploadRef.current = false;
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
    if (!isAudio && (parsePixel(width) === undefined || parsePixel(height) === undefined)) {
      setError("像素寬高請填 1–8192 的整數，或留空保持原尺寸");
      return;
    }
    interactedRef.current = true;
    activeUploadRef.current = true;
    keepPreparedRef.current = false;
    setServerDeleted(false);
    setDirectDownloadStarted(false);
    setError("");
    setResult(null);
    // Keep the previous job id until createJob returns the new one, so a
    // reload in between still restores a real job instead of a blank form.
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
      navigator
        .share({ files: [preparedFile], title: preparedFile.name })
        .then(() => {
          // Saved/shared: the server copy goes away immediately. A
          // cancelled share sheet (AbortError) keeps it for a retry.
          deleteServerCopy();
        })
        .catch((shareError: unknown) => {
          if (shareError instanceof Error && shareError.name === "AbortError") return;
          anchorDownload(preparedFile);
          deleteServerCopy();
        });
    } else {
      // The anchor downloads from memory, so deleting the server copy
      // right away cannot truncate it.
      anchorDownload(preparedFile);
      deleteServerCopy();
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
            disabled={busy}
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
              {file ? file.name : (inputName ?? "尚未選擇檔案")}
            </span>
            <span className="mt-1 block text-sm text-[var(--dim)]">
              {file
                ? formatSize(file.size)
                : inputName
                  ? busy || completed
                    ? "上次選擇的檔案"
                    : "頁面重新載入後檔案需重新選擇，點此重新選擇"
                  : "拖放檔案至此，或點選上傳（上限 128MB）"}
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
              disabled={busy}
              onChange={(event) => {
                interactedRef.current = true;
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
              <optgroup label="圖片">
                {IMAGE_FORMATS.map((f) => (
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
              disabled={busy}
              onChange={(event) => {
                interactedRef.current = true;
                setQuality(event.target.value as Quality);
              }}
              className={selectClass}
            >
              <option value="高">高</option>
              <option value="中">中</option>
              <option value="低">低</option>
            </select>
          </div>
          {!isAudio && !isImage && (
          <div className="mt-3 flex items-center gap-3">
            <label htmlFor="resolution" className={labelClass}>
              解析度（影片）
            </label>
            <select
              id="resolution"
              value={resolution}
              disabled={busy}
              onChange={(event) => {
                interactedRef.current = true;
                setResolution(event.target.value as Resolution);
              }}
              className={selectClass}
            >
              <option value="原始">原始</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="480p">480p</option>
            </select>
          </div>
          )}
          {!isAudio && (
            <>
              <div className="mt-3 flex items-center gap-3">
                <span className={labelClass}>自訂像素</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={8192}
                  step={1}
                  aria-label="寬度（像素）"
                  placeholder="寬"
                  value={width}
                  disabled={busy}
                  onChange={(event) => {
                    interactedRef.current = true;
                    setWidth(event.target.value);
                  }}
                  className={selectClass}
                />
                <span className="shrink-0 text-sm text-[var(--dim)]">×</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={8192}
                  step={1}
                  aria-label="高度（像素）"
                  placeholder="高"
                  value={height}
                  disabled={busy}
                  onChange={(event) => {
                    interactedRef.current = true;
                    setHeight(event.target.value);
                  }}
                  className={selectClass}
                />
              </div>
              <p className="mt-1.5 pl-27 text-[13px] text-[var(--dim)]">
                留空保持原尺寸；只填一邊，另一邊自動等比例；兩邊都填就照填的尺寸（可能拉伸）
                {!isImage && "，填了像素就不用上面的解析度"}
              </p>
            </>
          )}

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
                : completed && !serverDeleted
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

          {/* 下載成品。存檔後伺服器暫存立刻刪除；preparedFile 在記憶體
              裡，刪完仍可再存一次。 */}
          {completed && prepareState === "ready" && preparedFile && (downloadUrl || serverDeleted) && (
            <>
              <button
                type="button"
                onClick={handleSave}
                className="mt-4 block w-full rounded-lg bg-[var(--success)] px-6 py-3 text-center text-base font-bold text-white transition-colors hover:bg-[var(--success-hover)]"
              >
                {`下載 ${downloadFilename ?? preparedFile.name}${downloadSize || preparedFile.size ? `（${formatSize(downloadSize ?? preparedFile.size)}）` : ""}`}
              </button>
              {downloadUrl && !serverDeleted && (
                <a
                  href={downloadUrl}
                  download={downloadFilename ?? undefined}
                  onClick={() => setDirectDownloadStarted(true)}
                  className="mt-2 block py-1 text-center text-sm text-[var(--dim)] underline"
                >
                  或點此直接下載
                </a>
              )}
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
          {completed && downloadUrl && !serverDeleted && (prepareState === "failed" || prepareState === "idle") && (
            <a
              href={downloadUrl}
              download={downloadFilename ?? undefined}
              onClick={() => setDirectDownloadStarted(true)}
              className="mt-4 block w-full rounded-lg bg-[var(--success)] px-6 py-3 text-center text-base font-bold text-white transition-colors hover:bg-[var(--success-hover)]"
            >
              {`下載 ${downloadFilename ?? "成品"}${downloadSize ? `（${formatSize(downloadSize)}）` : ""}`}
            </a>
          )}

          {/* 直接連結下載無法偵測完成時機：取走後點此立刻刪暫存，
              不用等 15 分鐘。 */}
          {completed && directDownloadStarted && !serverDeleted && (
            <button
              type="button"
              onClick={deleteServerCopy}
              className="mt-3 block w-full rounded-lg border border-[var(--border)] px-6 py-2.5 text-center text-sm text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
            >
              已下載完成，刪除伺服器暫存
            </button>
          )}
          {serverDeleted && (
            <p className="mt-3 text-center text-sm text-[var(--dim)]">
              已取走檔案，伺服器上的暫存已刪除。
            </p>
          )}

          {/* 清除任務狀態：連伺服器暫存一起刪，回到乾淨表單重試 */}
          {((pendingJobId !== null && phase !== "uploading") || serverDeleted) && (
            <button
              type="button"
              onClick={resetResult}
              className="mt-3 block w-full py-1 text-center text-sm text-[var(--dim)] underline"
            >
              {serverDeleted ? "重新開始" : "刪除目前任務與暫存，重新開始"}
            </button>
          )}

          <p className="mt-4 text-center text-[13px] leading-relaxed text-[var(--dim)]">
            成品下載存檔後，伺服器暫存立刻刪除，不等 15 分鐘；
            還沒下載的檔案 15 分鐘後自動刪除，不會留在伺服器——
            不用把檔案交給可能偷偷備份的第三方轉檔網站。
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
