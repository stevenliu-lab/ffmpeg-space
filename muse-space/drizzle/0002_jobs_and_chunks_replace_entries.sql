DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  input_name TEXT NOT NULL,
  format TEXT NOT NULL,
  quality TEXT NOT NULL,
  resolution TEXT NOT NULL,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  input_blob_key TEXT,
  blob_key TEXT,
  filename TEXT,
  file_size INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE job_chunks (
  job_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job_id, chunk_index)
);
