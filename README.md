# ffmpeg 轉碼器（Muse Space）

Built for Muse Spaces — 非官方專案，與 Meta 無關。

上傳影音檔案，直接透過介面轉成你要的格式。支援即時進度顯示，手機也能直接操作並存檔。

* **支援影片格式**：mp4, mkv, webm, avi, mov, flv, wmv, mpg, ts, m4v, 3gp, ogv, gif
* **支援音訊格式**：mp3, wav, flac, ogg, m4a, aac, opus, wma, aiff
* **實用功能**：可自訂畫質與解析度
* **隱私保護**：第三方轉檔網站有可能偷偷備份你上傳的檔案；這個工具跑在你自己的 Muse 空間裡，上傳的原檔與轉好的成品 15 分鐘後自動刪除，不留備份

## 在 Muse 上使用

不用自己設定環境，直接複製下面這段話貼給你的 **Muse**，它就會自動幫你裝好環境並掛載完成：

```text
請幫我把 https://github.com/stevenliu-lab/ffmpeg-space 掛載成一個 fullstack 空間（執行 server.py 搭配 index.html），並順便確認環境裡有安裝 ffmpeg。重要：轉檔必須用背景任務加前端輪詢進度，不要在單次請求裡同步等 ffmpeg 跑完，空間單次請求有 30 秒上限，同步等會被砍掉報錯。
```

掛好之後，在側邊欄點開空間就能直接上傳檔案轉檔。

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
