import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per conversion job. The uploaded input and the finished output
// live in ctx.blobs; the row tracks status/progress for polling.
export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  inputName: text("input_name").notNull(),
  format: text("format").notNull(),
  quality: text("quality").notNull(),
  resolution: text("resolution").notNull(),
  // Custom output size in pixels (image/video); null = keep original /
  // auto-scale that side to preserve aspect ratio.
  width: integer("width"),
  height: integer("height"),
  status: text("status", {
    enum: ["uploading", "converting", "completed", "failed"],
  }).notNull(),
  progress: real("progress").notNull().default(0),
  message: text("message").notNull().default(""),
  // Who created the job (verified viewer identity), so latest-job
  // recovery can hand a finished file back to its creator and nobody else.
  viewerKey: text("viewer_key"),
  // Unguessable per-job token issued to the creator at createJob; the
  // client must present it to deleteJob, so knowing a job id alone is
  // not enough to destroy someone else's files. Null on legacy rows.
  deleteToken: text("delete_token"),
  inputBlobKey: text("input_blob_key"),
  blobKey: text("blob_key"),
  filename: text("filename"),
  fileSize: integer("file_size"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Base64 slices, used twice per job: first the client's upload chunks
// (assembled into the input blob, then deleted), then, on the large-file
// agent path, the finished file's slices (assembled by completeJob).
export const jobChunks = sqliteTable("job_chunks", {
  jobId: text("job_id").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  data: text("data").notNull(),
});
