# ffmpeg 轉碼器（Muse Space）

Built for [Muse Spaces](https://muse.ai) — 非官方專案，與 Meta 無關。

上傳影音檔案，用 ffmpeg 轉成你要的格式。支援影片 mp4/mkv/webm/avi/mov/flv/wmv/mpg/ts/m4v/3gp/ogv/gif，音訊 mp3/wav/flac/ogg/m4a/aac/opus/wma/aiff，可選畫質與解析度，進度顯示，手機可存檔。

## 執行

需要 Python 3 與 ffmpeg 在 PATH。

```bash
python3 server.py   # 預設綁 127.0.0.1:8766
```

瀏覽器開 http://127.0.0.1:8766

注意：沒有登入驗證，不要直接暴露到公開網路。

## 授權

MITNC-1.0 (MIT + NO CLAUDE)，見 [LICENSE](LICENSE)。
