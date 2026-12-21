# ffmpeg 轉碼器（Muse Space）

Built for Muse Spaces — 非官方專案，與 Meta 無關。

上傳影音檔案，直接透過介面轉成你要的格式。支援即時進度顯示，手機也能直接操作並存檔。

* **支援影片格式**：mp4, mkv, webm, avi, mov, flv, wmv, mpg, ts, m4v, 3gp, ogv, gif
* **支援音訊格式**：mp3, wav, flac, ogg, m4a, aac, opus, wma, aiff
* **實用功能**：可自訂畫質與解析度

## 使用方式（Muse 用戶）

不需要在自己電腦上安裝任何程式，只要將本專案掛載到你自己的 **Muse** 環境即可直接使用：

1. 複製本專案的 GitHub 網址：`https://github.com/stevenliu-lab/ffmpeg-space`
2. 打開你的 **Muse**，選擇匯入／掛載 GitHub 專案並貼上網址
3. 等待環境自動啟動後，即可直接透過介面開始轉檔

---

## 本機開發執行（給進階用戶）

只需 **Python 3**。系統沒有 ffmpeg 也沒關係，啟動時會自動 pip 安裝備援（imageio-ffmpeg）：

```bash
python3 server.py # 預設綁定 127.0.0.1:8766
```

啟動後於瀏覽器開啟 `http://127.0.0.1:8766` 即可使用。
> ⚠️ **安全提醒**：本機版沒有登入驗證機制，請勿直接將此連接埠暴露在公開網路上。

## 授權條款 (License)

本專案採用 [MITNC-1.0 (MIT + NO CLAUDE)](./LICENSE) 授權。

* **一般用戶**：完全免費，可自由掛載、使用、修改或分享。
* **限制對象**：僅禁止 Anthropic 及其關聯產品（如 Claude）用於 AI 模型訓練、評估或相關商業用途。
