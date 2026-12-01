"""Local Neural TTS gateway for Gudong Online.

Binds to loopback only by default. The browser never receives provider secrets.
CosyVoice model weights and authorized voice references are installed separately.
"""
from __future__ import annotations

import io
import json
import os
import sys
import threading
from pathlib import Path
from typing import Literal, Optional

import httpx
import numpy as np
import soundfile as sf
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field, ConfigDict
from starlette.concurrency import run_in_threadpool

ROOT = Path(__file__).resolve().parent
VOICE_DIR = (ROOT / "voices").resolve()
load_dotenv(ROOT / ".env")

def configured_path(name: str, default: str) -> Path:
    value = Path(os.getenv(name, default)).expanduser()
    return (value if value.is_absolute() else ROOT / value).resolve()


COSYVOICE_REPO = configured_path("COSYVOICE_REPO", "../CosyVoice")
COSYVOICE_MODEL_DIR = configured_path("COSYVOICE_MODEL_DIR", "../pretrained_models/Fun-CosyVoice3-0.5B-2512")
ELEVENLABS_API_KEY = os.getenv("ELEVENLABS_API_KEY", "").strip()
ELEVENLABS_MODEL_ID = os.getenv("ELEVENLABS_MODEL_ID", "eleven_v4").strip() or "eleven_v4"
ALLOWED_ORIGINS = [x.strip() for x in os.getenv(
    "TTS_ALLOWED_ORIGINS",
    "https://kenofkr.github.io,http://localhost:5173,http://127.0.0.1:5173"
).split(",") if x.strip()]

VOICE_CONFIG_PATH = ROOT / "voice_profiles.json"
VOICE_EXAMPLE_PATH = ROOT / "voice_profiles.example.json"
_model = None
_model_lock = threading.Lock()
_synthesis_lock = threading.Lock()

app = FastAPI(title="Gudong Local Neural TTS", version="10.10.1")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Accept"],
    expose_headers=["X-TTS-Engine", "X-TTS-Speaker"],
)


@app.middleware("http")
async def private_network_access_header(request: Request, call_next):
    response = await call_next(request)
    # Chrome's local-network permission path may request this during preflight.
    if request.headers.get("access-control-request-private-network", "").lower() == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


class SpeechRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    provider: Literal["cosyvoice", "elevenlabs"] = "cosyvoice"
    text: str = Field(min_length=1, max_length=1200)
    speaker_key: str = Field(default="default", min_length=1, max_length=64)
    emotion: str = Field(default="conversational", max_length=32)
    intensity: float = Field(default=0.35, ge=0, le=1)
    pace: str = Field(default="normal", max_length=24)
    delivery: str = Field(default="natural", max_length=32)
    voice_style: str = Field(default="conversational", max_length=64)
    voice_direction: str = Field(default="自然、清晰的台灣華語口語", max_length=240)
    rate: float = Field(default=1.0, ge=0.85, le=1.2)
    format: Literal["wav", "mp3"] = "wav"


def load_voice_profiles() -> dict:
    path = VOICE_CONFIG_PATH if VOICE_CONFIG_PATH.exists() else VOICE_EXAMPLE_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"聲線設定檔讀取失敗：{exc}")


def profile_for(speaker_key: str) -> dict:
    profiles = load_voice_profiles()
    profile = profiles.get(speaker_key) or profiles.get("default")
    if not isinstance(profile, dict):
        raise HTTPException(status_code=422, detail=f"找不到聲線設定：{speaker_key}")
    return profile


def resolve_voice_reference(relative_path: str) -> Path:
    if not relative_path:
        raise HTTPException(
            status_code=422,
            detail="尚未設定這位玩家的參考錄音。請把有使用授權的 WAV 放入 tts_server/voices，並填入 voice_profiles.json。"
        )
    path = (VOICE_DIR / relative_path).resolve()
    try:
        path.relative_to(VOICE_DIR)
    except ValueError:
        raise HTTPException(status_code=400, detail="參考錄音路徑只能位於 tts_server/voices 目錄內")
    if not path.is_file():
        raise HTTPException(status_code=422, detail=f"找不到參考錄音：{relative_path}")
    return path


def emotion_instruction(req: SpeechRequest) -> str:
    emotion_map = {
        "conversational": "自然、放鬆、像台灣玩家平常聊天",
        "assertive": "堅定、有主見、重點清楚，帶適度壓迫感",
        "defensive": "略帶急切但努力保持冷靜，像正在解釋自己的判斷",
        "defiant": "果斷、有氣勢、帶挑戰意味，但不要大吼",
        "confident": "沉穩、自信、語氣篤定",
        "curious": "帶疑問與探索感，像邊思考邊確認資訊",
        "hesitant": "稍微猶豫、保留，語速放慢並自然停頓",
        "amused": "輕鬆、有一點幽默感，避免刻意大笑",
    }
    pace_map = {"slow": "稍慢", "measured": "有節奏並適度停頓", "normal": "自然", "brisk": "稍快但咬字清楚"}
    delivery_map = {
        "natural": "自然口語", "bold": "果斷直接", "direct": "直接清楚", "firm": "堅定但克制",
        "clear": "清楚穩定", "questioning": "帶疑問語氣", "thoughtful": "思考中、保留判斷", "playful": "輕鬆俏皮"
    }
    return (
        f"請使用台灣華語。情緒：{emotion_map.get(req.emotion, '自然對話')}；"
        f"語速：{pace_map.get(req.pace, '自然')}；表達：{delivery_map.get(req.delivery, '自然口語')}。"
        f"音色風格：{req.voice_style}。聲音表現方向：{req.voice_direction}。語速倍率參考：{req.rate:.2f}。"
        "保留真人說話的自然停頓與語調，標點處適度換氣；原文若已有嗯、啊、啦等語氣詞，請自然帶過。不要機械朗讀，也不要自行增加原文沒有的資訊。<|endofprompt|>"
    )


def load_cosyvoice_model():
    global _model
    if _model is not None:
        return _model
    with _model_lock:
        if _model is not None:
            return _model
        python_dir = COSYVOICE_REPO / "python"
        if not python_dir.is_dir():
            raise RuntimeError(
                f"找不到 CosyVoice 原始碼：{python_dir}。請依 tts_server/README.md 安裝官方 CosyVoice3。"
            )
        if not COSYVOICE_MODEL_DIR.is_dir():
            raise RuntimeError(
                f"找不到 CosyVoice 模型：{COSYVOICE_MODEL_DIR}。請先下載 Fun-CosyVoice3-0.5B-2512。"
            )
        sys.path.insert(0, str(python_dir))
        matcha_dir = COSYVOICE_REPO / "third_party" / "Matcha-TTS"
        if matcha_dir.is_dir():
            sys.path.insert(0, str(matcha_dir))
        try:
            from cosyvoice.cli.cosyvoice import AutoModel  # type: ignore
            _model = AutoModel(model_dir=str(COSYVOICE_MODEL_DIR))
        except Exception as exc:
            raise RuntimeError(
                "CosyVoice 模型載入失敗。AMD ROCm/Windows 目前需依本機 PyTorch 與 CosyVoice 依賴另行驗證："
                + str(exc)
            ) from exc
        return _model


def synthesize_cosyvoice(req: SpeechRequest) -> bytes:
    profile = profile_for(req.speaker_key)
    reference = resolve_voice_reference(str(profile.get("reference_audio") or ""))
    model = load_cosyvoice_model()
    if not hasattr(model, "inference_instruct2"):
        raise RuntimeError("目前載入的模型沒有 inference_instruct2；請確認使用 Fun-CosyVoice3 模型版本")

    prompt = str(reference)
    instruction = emotion_instruction(req)
    chunks = []
    # CosyVoice 會執行 GPU 推論；同步鎖避免多個瀏覽器同時爭用單一模型實例。
    with _synthesis_lock:
        for result in model.inference_instruct2(
            tts_text=req.text,
            instruct_text=instruction,
            prompt_wav=prompt,
            stream=False,
        ):
            speech = result.get("tts_speech") if isinstance(result, dict) else None
            if speech is None:
                continue
            if hasattr(speech, "detach"):
                speech = speech.detach().float().cpu().numpy()
            arr = np.asarray(speech, dtype=np.float32).squeeze()
            if arr.size:
                chunks.append(arr.reshape(-1))
    if not chunks:
        raise RuntimeError("CosyVoice 沒有產生有效音訊")
    audio = np.concatenate(chunks)
    sample_rate = int(getattr(model, "sample_rate", 24000))
    out = io.BytesIO()
    sf.write(out, audio, sample_rate, format="WAV", subtype="PCM_16")
    return out.getvalue()


EMOTION_TAGS = {
    "assertive": "[confident]",
    "defiant": "[confident]",
    "confident": "[confident]",
    "curious": "[curious]",
    "amused": "[mischievously]",
    "hesitant": "[sighs]",
}


async def synthesize_elevenlabs(req: SpeechRequest) -> bytes:
    if not ELEVENLABS_API_KEY:
        raise HTTPException(status_code=503, detail="尚未在 tts_server/.env 設定 ELEVENLABS_API_KEY")
    profile = profile_for(req.speaker_key)
    voice_id = str(profile.get("elevenlabs_voice_id") or "").strip()
    if not voice_id:
        raise HTTPException(status_code=422, detail=f"{req.speaker_key} 尚未設定 ElevenLabs Voice ID")

    tag = EMOTION_TAGS.get(req.emotion, "")
    text = f"{tag} {req.text}".strip() if tag else req.text
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream"
    payload = {
        "text": text,
        "model_id": ELEVENLABS_MODEL_ID,
        "voice_settings": {
            "stability": max(0.0, min(1.0, 0.62 - req.intensity * 0.25)),
            "similarity_boost": 0.8,
            "style": max(0.0, min(1.0, req.intensity * 0.7)),
            "use_speaker_boost": True,
        },
    }
    headers = {"xi-api-key": ELEVENLABS_API_KEY, "Content-Type": "application/json", "Accept": "audio/mpeg"}
    params = {"output_format": "mp3_44100_128"}
    timeout = httpx.Timeout(90.0, connect=12.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            response = await client.post(url, params=params, json=payload, headers=headers)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"ElevenLabs 連線失敗：{exc}") from exc
    if response.status_code >= 400:
        # 不回傳 request headers，也不把 API Key 放進錯誤內容。
        detail = response.text[:400]
        raise HTTPException(status_code=502, detail=f"ElevenLabs HTTP {response.status_code}：{detail}")
    if len(response.content) < 128:
        raise HTTPException(status_code=502, detail="ElevenLabs 回傳音檔過小")
    return response.content


@app.get("/health")
async def health():
    model_loaded = _model is not None
    gpu_available = False
    device_name = None
    try:
        import torch  # optional; the lightweight service can still run without model dependencies
        gpu_available = bool(torch.cuda.is_available())
        if gpu_available:
            device_name = str(torch.cuda.get_device_name(0))
    except Exception:
        pass
    profiles = load_voice_profiles()
    configured = sum(1 for key, value in profiles.items() if key != "default" and isinstance(value, dict) and (value.get("reference_audio") or value.get("elevenlabs_voice_id")))
    return {
        "ok": True,
        "engine": "Gudong Neural TTS Gateway",
        "version": app.version,
        "cosyvoice_repo_found": (COSYVOICE_REPO / "python").is_dir(),
        "cosyvoice_model_found": COSYVOICE_MODEL_DIR.is_dir(),
        "model_loaded": model_loaded,
        "gpu_available": gpu_available,
        "device_name": device_name,
        "elevenlabs_configured": bool(ELEVENLABS_API_KEY),
        "speaker_profiles_configured": configured,
        "allowed_origins": ALLOWED_ORIGINS,
    }


@app.get("/v1/voices")
async def voices():
    profiles = load_voice_profiles()
    return {
        "voices": [
            {
                "speaker_key": key,
                "name": value.get("name", key),
                "cosyvoice_configured": bool(value.get("reference_audio")),
                "elevenlabs_configured": bool(value.get("elevenlabs_voice_id")),
                "style": value.get("style", "conversational"),
                "direction": value.get("direction", ""),
            }
            for key, value in profiles.items() if key != "default" and isinstance(value, dict)
        ]
    }


@app.post("/v1/audio/speech")
async def audio_speech(req: SpeechRequest):
    if not req.text.strip():
        raise HTTPException(status_code=422, detail="文字內容不可空白")
    try:
        if req.provider == "cosyvoice":
            audio = await run_in_threadpool(synthesize_cosyvoice, req)
            media_type = "audio/wav"
            engine = "cosyvoice3"
        else:
            audio = await synthesize_elevenlabs(req)
            media_type = "audio/mpeg"
            engine = "elevenlabs"
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"{req.provider} 語音合成失敗：{exc}") from exc
    return Response(
        content=audio,
        media_type=media_type,
        headers={"Cache-Control": "no-store", "X-TTS-Engine": engine, "X-TTS-Speaker": req.speaker_key},
    )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("server:app", host="127.0.0.1", port=8000, reload=False)
