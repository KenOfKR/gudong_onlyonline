# v10.10.1 安靜播報修正與 Neural TTS 安裝

## 先說明本版的聲音行為

- AI 發言**不再使用 Google／Windows／瀏覽器內建語音**。
- CosyVoice 3 或 ElevenLabs 神經語音服務沒有啟動、尚未設定聲線、生成失敗或播放失敗時，該句只保留文字並靜音略過，不會切回系統女聲。
- 遊戲狀態進入 `gameover` 時，房間提交層會同步停止目前音檔、取消尚未完成的請求、清除待播佇列；結算後不會繼續朗讀。
- 如果你目前還開著舊版 v10.10.0 分頁，請關閉舊分頁並重新載入 v10.10.1。舊 JavaScript 已開始的瀏覽器語音不會被尚未更新的分頁程式自動替換。

## 1. 部署網頁

將整個專案部署至既有 GitHub Pages 或其他 HTTPS 靜態網站。既有語音輸入、SpeechRecognition、公開字幕及語音操作仍由 `js/voice.js` 處理；本次只是移除該模組的系統語音輸出，不會移除收音功能。

## 2. 啟動本機 TTS 閘道

Windows PowerShell：

```powershell
cd tts_server
py -3.10 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
Copy-Item voice_profiles.example.json voice_profiles.json
python -m uvicorn server:app --host 127.0.0.1 --port 8000
```

也可執行 `tts_server/run_windows.bat`。本機閘道只綁定 `127.0.0.1`，不會開放成區域網路服務。這一步只啟動 API；不會自動下載大型模型或安裝 GPU 套件。

## 3. 選擇語音引擎

- **CosyVoice 3**：依 `tts_server/README.md` 安裝模型權重與相依套件，設定各 botId 的授權參考錄音。模型權重未包含在 ZIP。
- **ElevenLabs**：在 `tts_server/.env` 設定 `ELEVENLABS_API_KEY`，並在 `voice_profiles.json` 為 botId 填入 `elevenlabs_voice_id`。金鑰只留在本機伺服器，不放前端或 Firebase。
- **沒有服務時**：AI 仍照常產生文字和投票，但語音保持安靜；不再提供 Web Speech／Google 女聲備援。

## 4. 瀏覽器授權與試聽

1. 以 HTTPS 開啟遊戲。
2. 啟動本機 TTS 閘道。
3. 進入設定 →「AI 角色神經語音」→ 按「測試本機服務」。
4. 依 Chrome 提示允許網站連接本機網路／loopback。
5. 選擇角色，按「啟用播放並試聽」。
6. 試聽成功後再開始正式對局。

網頁不會在載入時掃描 localhost；只有使用者主動按連線測試後才會呼叫本機服務。更換網站網域時，請把新來源加入 `tts_server/.env` 的 `TTS_ALLOWED_ORIGINS`，不要使用萬用 `*`。

## 5. 播報佇列與結算

- 一般模式不等待語音生成，不拖慢遊戲流程。
- 播報佇列最多保留 2 句待播內容，避免網路／模型太慢時累積整局發言。
- 首次載入只建立歷史發言游標，不倒播舊台詞。
- 靜音期間新產生的台詞會被消耗並略過，重新開啟不會補播。
- 進入 `gameover` 時立即停止與清空；同一局後續新收到的 speech 也會略過。
- 可選「同步播報（AI 念完才輪下一位）」，預設關閉。此模式會等待當句播放完成，適合想做實況式逐人輪播的測試；音訊失敗或逾時不會阻塞回合。

## 6. 41 位角色聲線

目前是 41 個固定 botId 聲線設定槽，不代表已經附有 41 個可用聲音。需要每個 botId 自己的合法參考錄音或 ElevenLabs Voice ID。角色身份每局變動時，音色仍跟著玩家 botId，不跟著角色身份切換。

## 7. AMD / RX 9070 XT 注意事項

ROCm／PyTorch 對 RX 9070 XT 的支援，不代表 CosyVoice 官方所有依賴與安裝步驟都能直接在 Windows 原生環境運作。請先依 `tts_server/README.md` 的相容性說明建立獨立環境，不要用 NVIDIA/CUDA 安裝指令覆蓋已安裝的 AMD ROCm PyTorch。此候選版沒有在使用者的 GPU 上完成真實推論測試。

## 8. 本版限制與人工驗收

- 使用完整音檔生成後播放，尚未提供逐 chunk 即時串流。
- 未提供模型權重、參考錄音、ElevenLabs Voice ID 或 API 金鑰。
- 自動回歸已驗證語音佇列、去重、gameover 停播與伺服器介面；仍需在實際 Chrome／HTTPS／本機服務環境試聽確認音量、延遲、聲線和中止表現。
