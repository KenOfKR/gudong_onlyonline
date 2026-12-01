# Gudong v10.10.1 Neural TTS 本機閘道

這是網頁版《古董局中局》的獨立 TTS 服務。它只監聽 `127.0.0.1`，瀏覽器送出的內容只有發言文字、穩定 `botId`、表演情緒與語速；CosyVoice 參考錄音路徑、ElevenLabs API Key 都留在本機伺服器，不會由前端指定。

## 目前交付範圍與必要前置

- 前端已整合語音播放佇列、字幕所對應的發言 ID、音檔快取、角色音色設定與情緒表演 metadata。
- 本服務已提供 `/health`、`/v1/voices`、`/v1/audio/speech`。
- 專案內附 41 位玩家的聲線設定範本，但**未附 41 份參考錄音、ElevenLabs Voice ID 或模型權重**。因此解壓後不能直接期待 41 位玩家已經有各自的擬真聲音；必須自行加入取得合法授權的參考錄音或 Voice ID。
- CosyVoice 本機推論尚未在使用者的 RX 9070 XT 電腦上實測。本服務會在真正呼叫時載入模型，`/health` 會回報模型、GPU 狀態；目前沒有偷偷下載模型或安裝 GPU 套件。

## A. 建立輕量語音閘道環境（Windows）

在本資料夾開啟 PowerShell：

```powershell
py -3.10 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
Copy-Item voice_profiles.example.json voice_profiles.json
```

若你的電腦沒有 Python 3.10，可先安裝 Python 3.10；CosyVoice 上游專案的安裝說明目前以 Python 3.10 為主要環境。本服務本身較新版本的 FastAPI 也可能可運作，但模型環境要優先服從 CosyVoice 上游相依性。

啟動：

```powershell
.\.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8000
```

也可雙擊 `run_windows.bat`。服務只綁定本機 loopback，不會開放給同一區域網路的其他裝置。

## B. CosyVoice 3 模型安裝

依照官方專案文件另行安裝：

- 原始碼：<https://github.com/QwenAudio/CosyVoice>
- 模型：`FunAudioLLM/Fun-CosyVoice3-0.5B-2512`
- 上游範例使用 `AutoModel(model_dir=...)` 及 `inference_instruct2(...)`。

在 `tts_server` 資料夾內執行（讓 `CosyVoice` 與 `tts_server` 同層）：

```powershell
git clone --recursive https://github.com/QwenAudio/CosyVoice.git ..\CosyVoice
```

在受上游支援的環境中，需於**同一個 Python 環境**安裝 CosyVoice 依賴，再安裝本閘道依賴：

```powershell
pip install -r ..\CosyVoice\requirements.txt
pip install -r requirements.txt
```

官方目前的 requirements 對 PyTorch／ONNX Runtime 有明確版本與 CUDA 依賴；RX 9070 XT 的 ROCm 環境不可照抄這份安裝清單，否則 pip 可能覆蓋 ROCm PyTorch。AMD 路線請先在 WSL2 建立相容環境，再逐項解決 CosyVoice 的版本相依性。

模型權重請依官方模型頁的授權與下載指引下載至：

```text
pretrained_models/Fun-CosyVoice3-0.5B-2512/
```

也可在 `tts_server` 目錄下使用已安裝的 ModelScope SDK 下載：

```powershell
python -c "from modelscope import snapshot_download; snapshot_download('FunAudioLLM/Fun-CosyVoice3-0.5B-2512', local_dir='../pretrained_models/Fun-CosyVoice3-0.5B-2512')"
```

確認 `.env` 的 `COSYVOICE_REPO` 和 `COSYVOICE_MODEL_DIR` 指向正確路徑。官方 CosyVoice requirements 目前固定了特定 PyTorch／ONNX Runtime 版本；請勿直接把 NVIDIA 專用安裝指令當成 AMD 安裝步驟。

### AMD RX 9070 XT 注意事項

AMD ROCm 7.2 系列文件已列出 RX 9070 XT 的部分 PyTorch／WSL2 支援，但這不代表 CosyVoice 上游所有依賴和自訂算子已經驗證支援 ROCm。你目前的 RX 9070 XT 16GB 可以作為實驗目標，但可能需要 WSL2、相容的 ROCm PyTorch wheel，以及調整 CosyVoice 相依套件。這個候選版不會自動替你安裝不確定的 GPU 套件，也不會宣稱 AMD GPU 已可直接推論。先以 `/health` 查看 `gpu_available`、`device_name`，再進行模型測試。

若 AMD 相依性不相容，請先停在閘道已啟動、模型未載入的狀態，不要任意覆蓋系統既有 PyTorch。ElevenLabs 雲端路徑可獨立使用，不依賴本機 CosyVoice 模型。

## C. 綁定各玩家的聲線

1. 將 `voice_profiles.example.json` 複製為 `voice_profiles.json`（上一步已執行）。
2. 先從 6 位試點開始：Molly `bot_016`、張懿 `bot_030`、Penny `bot_022`、昱全 `bot_020`、順欸 `bot_004`、熊寶 `bot_036`。
3. CosyVoice：把有授權的 WAV 放到 `voices/`，在相同 botId 的設定填入 `reference_audio`。CosyVoice 3 的 `inference_instruct2` 不要求額外的參考逐字稿。
4. ElevenLabs：在 ElevenLabs 建立／取得有授權的 Voice ID，填入 `elevenlabs_voice_id`。
5. 真正音色個體差異必須靠每位玩家各自的參考錄音或 Voice ID；只有 `style` 與 `direction` 文字描述時，仍可能由同一個基礎音色生成，不能視為 41 個獨立聲線。

參考錄音的格式與同意要求見 `voices/README.md`。不得使用未獲授權的真人、名人或演員聲音。

## D. ElevenLabs 雲端引擎（可選）

把 API Key 寫到 `tts_server/.env`：

```dotenv
ELEVENLABS_API_KEY=你的_API_KEY
ELEVENLABS_MODEL_ID=eleven_v4
```

再把每位玩家的 `elevenlabs_voice_id` 寫入 `voice_profiles.json`。API Key 只由 Python 服務讀取，絕不可貼進網頁 JavaScript、Firebase 房間資料或 GitHub Pages。

## E. 從 GitHub Pages 網頁連線

1. 使用 HTTPS 開啟遊戲網頁（GitHub Pages 已使用 HTTPS）。
2. 啟動本機 TTS 服務。
3. 遊戲右上角設定 → AI 角色神經語音 → 按「測試本機服務」。
4. Chrome 可能要求允許該網站存取本機網路／loopback，只有使用者主動按測試時才會發起請求。
5. 選取角色並按「啟用播放並試聽」。確認播放正常後再進入遊戲。

若你修改了 GitHub Pages 網域，請同步更新 `.env` 的 `TTS_ALLOWED_ORIGINS`。不要改成萬用 `*`。

## API

- `GET /health`：服務、模型、GPU 與聲線設定數量。
- `GET /v1/voices`：41 位玩家設定是否已填入 CosyVoice 參考錄音或 ElevenLabs Voice ID。
- `POST /v1/audio/speech`：使用 `provider`、`text`、`speaker_key`、`emotion`、`intensity`、`pace`、`delivery`、`voice_style`、`voice_direction` 產生語音。

目前 API 會先生成完整音檔再交給瀏覽器播放，採「逐句佇列」而非逐音訊 chunk 即時播放。CosyVoice 的上游模型本身支援 chunk streaming，但本版閘道尚未把 chunk 串流傳到瀏覽器；ElevenLabs 目前也採整段回傳緩衝。

本機服務只接受設定檔中的聲線 key，不接受瀏覽器傳入檔案路徑；參考錄音路徑限定在 `tts_server/voices/` 目錄內。
