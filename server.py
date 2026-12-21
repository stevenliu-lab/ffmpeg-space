import os
import re
import json
import uuid
import cgi
import subprocess
import threading
import shutil
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote

HOST = "127.0.0.1"
PORT = 8766
UPLOAD_DIR = "uploads"
DOWNLOAD_DIR = "downloads"
INDEX_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")

def find_ffmpeg():
    """系統有 ffmpeg 就用系統的；沒有就自動 pip 裝 imageio-ffmpeg 備援。"""
    p = shutil.which("ffmpeg")
    if p:
        return p
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        subprocess.check_call([sys.executable, "-m", "pip", "install", "--quiet", "--break-system-packages", "imageio-ffmpeg"])
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()

FFMPEG = find_ffmpeg()
FFPROBE = shutil.which("ffprobe")  # 沒有就進度回 -1，不影響轉檔

os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

# 隱私清理：上傳/產出檔案超過 15 分鐘自動刪除
def _cleanup_old_files(dirs, max_age=900):
    while True:
        time.sleep(60)
        now = time.time()
        for d in dirs:
            try:
                for name in os.listdir(d):
                    p = os.path.join(d, name)
                    try:
                        if os.path.isfile(p) and now - os.path.getmtime(p) > max_age:
                            os.remove(p)
                    except OSError:
                        pass
            except OSError:
                pass

threading.Thread(target=_cleanup_old_files, args=([UPLOAD_DIR, DOWNLOAD_DIR],), daemon=True).start()

VIDEO_FORMATS = {"mp4","mkv","webm","avi","mov","flv","wmv","mpg","ts","m4v","3gp","ogv","gif"}
AUDIO_FORMATS = {"mp3","wav","flac","ogg","m4a","aac","opus","wma","aiff"}
FORMAT_EXT = {f: "."+f for f in VIDEO_FORMATS | AUDIO_FORMATS}

QUALITY_SETTINGS = {
    "高": {"crf": "18", "bitrate": "2M"},
    "中": {"crf": "23", "bitrate": "1M"},
    "低": {"crf": "28", "bitrate": "500k"},
}
RESOLUTION_SETTINGS = {
    "原始": None,
    "1080p": "1920x1080",
    "720p": "1280x720",
    "480p": "854x480",
}

progress = {}

TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")

def get_duration(path):
    try:
        out = subprocess.check_output(
            [FFPROBE or "ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            stderr=subprocess.DEVNULL, text=True,
        )
        return float(out.strip())
    except Exception:
        return None

def build_ffmpeg_args(in_path, out_path, fmt, quality, resolution):
    args = [FFMPEG, "-y", "-i", in_path]
    vs = QUALITY_SETTINGS[quality]
    if fmt in VIDEO_FORMATS:
        if fmt == "webm":
            args += ["-c:v","libvpx-vp9","-crf",vs["crf"],"-b:v","0","-c:a","libopus"]
        elif fmt == "gif":
            args += ["-c:v","gif","-loop","0"]
        elif fmt == "ogv":
            args += ["-c:v","libtheora","-q:v","7","-c:a","libvorbis"]
        elif fmt == "wmv":
            args += ["-c:v","wmv2","-b:v",vs["bitrate"],"-c:a","wmav2"]
        elif fmt == "flv":
            args += ["-c:v","flv","-b:v",vs["bitrate"],"-c:a","libmp3lame"]
        elif fmt == "mpg":
            args += ["-c:v","mpeg2video","-b:v",vs["bitrate"],"-c:a","mp2"]
        elif fmt == "avi":
            args += ["-c:v","mpeg4","-b:v",vs["bitrate"],"-c:a","libmp3lame"]
        else:  # mp4 mkv mov ts m4v 3gp
            args += ["-c:v","libx264","-crf",vs["crf"],"-preset","medium","-c:a","aac","-b:a","128k"]
        res = RESOLUTION_SETTINGS.get(resolution)
        if res and fmt != "gif":
            args += ["-vf","scale="+res]
    else:
        args += ["-vn"]
        codec = {"mp3":"libmp3lame","wav":"pcm_s16le","flac":"flac","ogg":"libvorbis",
                 "m4a":"aac","aac":"aac","opus":"libopus","wma":"wmav2","aiff":"pcm_s16be"}[fmt]
        args += ["-c:a",codec]
        if fmt in {"mp3","ogg","m4a","aac","opus","wma"}:
            args += ["-b:a",vs["bitrate"]]
    args += [out_path]
    return args

def drain_stderr(proc, total_duration, state):
    buf = bytearray()
    while True:
        chunk = proc.stderr.read(4096)
        if not chunk:
            if proc.poll() is not None:
                break
            continue
        buf += chunk
        text = buf.decode("utf-8", errors="ignore")
        last_cur = None
        for m in TIME_RE.finditer(text):
            h, mm, ss = m.groups()
            last_cur = int(h) * 3600 + int(mm) * 60 + float(ss)
        if last_cur is not None:
            if total_duration and total_duration > 0:
                state["progress"] = min(100, int(last_cur / total_duration * 100))
            else:
                state["progress"] = -1
        idx = text.rfind("time=")
        if idx != -1:
            del buf[:idx]
    proc.wait()

def run_convert(rid, in_path, out_path, fmt, quality, resolution):
    state = progress[rid]
    try:
        total = get_duration(in_path)
        state["total_duration"] = total
        args = build_ffmpeg_args(in_path, out_path, fmt, quality, resolution)
        proc = subprocess.Popen(args, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL)
        drain_stderr(proc, total, state)
        if proc.returncode != 0:
            state["status"] = "error"
            state["error"] = "ffmpeg exit %d" % proc.returncode
            return
        if not os.path.exists(out_path):
            state["status"] = "error"
            state["error"] = "output missing"
            return
        state["status"] = "done"
        state["progress"] = 100
    except Exception as e:
        state["status"] = "error"
        state["error"] = str(e)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/":
            try:
                with open(INDEX_FILE, "rb") as f:
                    data = f.read()
            except FileNotFoundError:
                self._send_json({"error": "index not found"}, 404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if parsed.path == "/api/progress":
            qs = parse_qs(parsed.query)
            rid = qs.get("id", [None])[0]
            state = progress.get(rid)
            if not state:
                self._send_json({"error": "not found"}, 404)
                return
            out = {"status": state.get("status"), "progress": state.get("progress", 0),
                   "filename": state.get("filename", ""), "error": state.get("error", "")}
            self._send_json(out)
            return
        if parsed.path == "/api/download":
            qs = parse_qs(parsed.query)
            rid = qs.get("id", [None])[0]
            state = progress.get(rid)
            if not state or state.get("status") != "done":
                self._send_json({"error": "not ready"}, 404)
                return
            path = state["filepath"]
            name = state["download_name"]
            try:
                with open(path, "rb") as f:
                    data = f.read()
            except FileNotFoundError:
                self._send_json({"error": "file missing"}, 404)
                return
            enc = quote(name.encode("utf-8"))
            disposition = 'attachment; filename="%s"; filename*=UTF-8\'\'%s' % (name, enc)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", disposition)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/convert":
            self._send_json({"error": "not found"}, 404)
            return
        if self.headers.get("Content-Type", "").lower().find("multipart/form-data") == -1:
            self._send_json({"error": "bad content type"}, 400)
            return
        form = cgi.FieldStorage(
            fp=self.rfile,
            headers=self.headers,
            environ={"REQUEST_METHOD": "POST",
                     "CONTENT_TYPE": self.headers.get("Content-Type", ""),
                     "CONTENT_LENGTH": self.headers.get("Content-Length", "")},
        )
        file_item = form["file"] if "file" in form else None
        fmt = form.getvalue("format", "mp4")
        quality = form.getvalue("quality", "中")
        resolution = form.getvalue("resolution", "原始")
        if file_item is None or not file_item.filename:
            self._send_json({"error": "no file"}, 400)
            return
        if fmt not in FORMAT_EXT:
            self._send_json({"error": "bad format"}, 400)
            return
        if quality not in QUALITY_SETTINGS:
            self._send_json({"error": "bad quality"}, 400)
            return
        if resolution not in RESOLUTION_SETTINGS:
            self._send_json({"error": "bad resolution"}, 400)
            return
        if fmt in AUDIO_FORMATS and resolution != "原始":
            resolution = "原始"

        rid = uuid.uuid4().hex
        orig_name = os.path.basename(file_item.filename)
        base_name = os.path.splitext(orig_name)[0] or "file"
        in_path = os.path.join(UPLOAD_DIR, rid + "_" + orig_name)
        out_ext = FORMAT_EXT[fmt]
        out_name = base_name + out_ext
        out_path = os.path.join(DOWNLOAD_DIR, rid + "_" + out_name)
        try:
            with open(in_path, "wb") as f:
                f.write(file_item.file.read())
        except Exception:
            self._send_json({"error": "save failed"}, 500)
            return

        progress[rid] = {"status": "running", "progress": 0, "filename": out_name,
                         "download_name": out_name, "filepath": out_path, "error": ""}
        t = threading.Thread(target=run_convert, args=(rid, in_path, out_path, fmt, quality, resolution),
                             daemon=True)
        t.start()
        self._send_json({"id": rid})

def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("http://%s:%d" % (HOST, PORT))
    server.serve_forever()

if __name__ == "__main__":
    main()
