# v10.10.0 — Neural TTS 角色表演層

## 目標
將 AI 播報由未接線的瀏覽器語音輸出入口，升級為可切換的神經語音表演層；保留既有 Web Speech 語音辨識與語音指令流程。

## 主要更新

1. 新增 `js/tts.js`：本機 CosyVoice 閘道優先、ElevenLabs 本機安全閘道、瀏覽器 SpeechSynthesis 備援。
2. 41 位 Bot 以穩定 `botId` 設置獨立聲線槽與性格音色方向；聲音不隨每局角色身份切換。
3. 對接 `Strategy/Driver` 的公開對話焦點與最終台詞，產生情緒、強度、語速、表達方式 metadata；不將角色、陣營、私密查驗及 mind 傳入 TTS API。
4. `Engine.speak()` 為每句發言建立唯一 ID，並保存只用於聲音呈現的 performance metadata。
5. 透過 Firebase 房間更新觀察新 AI 發言，使用 speechId 去重；新加入房間的客戶端不倒播歷史台詞。
6. 播放使用序列佇列，避免音訊重疊；預設不阻塞遊戲引擎。另提供選用的同步播報模式：主機等待該句 speechId 播放完成，最長 35 秒後才繼續驅動下一位。
7. 新增 IndexedDB 與記憶體快取，控制快取大小；服務連線失敗後啟用 30 秒冷卻，避免每句都重複等待逾時。
8. 新增 `tts_server/`：FastAPI 閘道、CosyVoice3 adapter、ElevenLabs server-side adapter、健康狀態與 41 人聲線設定模板。CosyVoice3 adapter 依上游 `inference_instruct2(tts_text, instruct_text, prompt_wav, stream=False)` 介面傳入參考音檔。
9. 新增設定視窗的服務連線、試聽、聲線引擎與備援設定。
10. Web Speech API 語音辨識、字幕與指令流程維持獨立，不重寫原有輸入邏輯。
11. 靜音時仍消耗新發言的 speechId，不建立播放積壓；重新開啟播報不會補播靜音期間的歷史台詞。

## 重要限制

- 候選包不含 CosyVoice 模型權重、41 份參考錄音或 ElevenLabs Voice ID；需使用者自行安裝並提供合法授權的音色素材。CosyVoice 3 的 `inference_instruct2` 路徑只需參考音檔，不強制要求額外逐字稿。
- CosyVoice 官方依賴以 Python 3.10 與 NVIDIA/CUDA 路徑為主。RX 9070 XT 的 ROCm/PyTorch 支援不等於 CosyVoice 完整相容，AMD 路徑標示為實驗性，尚待使用者硬體實測。
- 語音服務不會在頁面載入時自動掃描 localhost；使用者需在設定頁按連線測試以觸發瀏覽器本機網路權限。
- 本版播放為整段音檔生成後逐句排隊，尚未把 CosyVoice 或 ElevenLabs 音訊 chunk 即時串流至瀏覽器。
- 預設 TTS 生成不改變遊戲回合時序；音訊在新發言同步後排隊播放。使用者可在設定中選擇同步播報，這會暫停主機推進下一位 AI，直到當句音訊結束或 35 秒逾時；不改變規則與票型，只改變主持節奏。

## 遊戲規則
`js/core/rules.js` 未修改；本版只變更語音輸出與發言呈現 metadata。
