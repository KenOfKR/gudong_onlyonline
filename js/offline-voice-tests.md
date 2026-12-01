# Offline voice integration notes

The module replaces only the capture provider (`Voice.start/stop/abort/isListening`).
It deliberately preserves `Voice.correct`, `Voice.prepare`, `Voice.parseCommand`,
voice-subtitle scoping, and the existing explicit voice-command confirmation flow.

Runtime dependencies (first-use download):
- browser-whisper 2.0.0 (MIT)
- @ricky0123/vad-web 0.0.30 (ISC)
- onnxruntime-web 1.22.0 (MIT)

Model choices:
- whisper-small: approximately 586 MB; default, multilingual Chinese recognition.
- whisper-base: approximately 206 MB; lighter and faster, usually less accurate.

Do not advertise this as zero-network on first launch. The runtime and selected model must
be downloaded once. Model weights are cached in OPFS; browser-whisper/ONNX runtime caches
its runtime assets. Clearing browser site data removes the model cache.
