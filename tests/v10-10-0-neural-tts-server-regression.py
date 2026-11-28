from fastapi.testclient import TestClient
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tts_server"))
import server

client = TestClient(server.app)

health = client.get('/health')
assert health.status_code == 200
assert health.json()['ok'] is True
assert health.json()['version'] == '10.10.1'

voices = client.get('/v1/voices')
assert voices.status_code == 200
voice_rows = voices.json()['voices']
assert len(voice_rows) == 41
assert len({row['speaker_key'] for row in voice_rows}) == 41
assert all(row['speaker_key'].startswith('bot_') for row in voice_rows)

preflight = client.options('/health', headers={
    'Origin': 'https://kenofkr.github.io',
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Private-Network': 'true',
})
assert preflight.status_code == 200
assert preflight.headers.get('access-control-allow-origin') == 'https://kenofkr.github.io'
assert preflight.headers.get('access-control-allow-private-network') == 'true'

# No voice reference or cloud Voice ID is fabricated in the shipped template.
missing_reference = client.post('/v1/audio/speech', json={
    'provider': 'cosyvoice', 'text': '語音閘道測試', 'speaker_key': 'bot_016'
})
assert missing_reference.status_code == 422
assert '參考錄音' in missing_reference.json()['detail']

# The API never accepts a filesystem path from the browser.
try:
    server.resolve_voice_reference('../outside.wav')
    raise AssertionError('voice path traversal must be rejected')
except server.HTTPException as exc:
    assert exc.status_code == 400

assert '*' not in server.ALLOWED_ORIGINS

# Exercise the real adapter call without loading model weights. This guards the
# upstream CosyVoice3 keyword contract (prompt_wav, not prompt_audio).
import numpy as np
class FakeCosyVoice3:
    sample_rate = 24000
    def inference_instruct2(self, *, tts_text, instruct_text, prompt_wav, stream=False):
        assert tts_text == '模型介面測試'
        assert prompt_wav == '/authorized/reference.wav'
        assert stream is False
        yield {'tts_speech': np.ones((1, 256), dtype=np.float32) * 0.01}

original_profile_for = server.profile_for
original_resolve_reference = server.resolve_voice_reference
original_load_model = server.load_cosyvoice_model
try:
    server.profile_for = lambda key: {'reference_audio': 'pilot.wav'}
    server.resolve_voice_reference = lambda value: Path('/authorized/reference.wav')
    server.load_cosyvoice_model = lambda: FakeCosyVoice3()
    audio = server.synthesize_cosyvoice(server.SpeechRequest(
        provider='cosyvoice', text='模型介面測試', speaker_key='bot_016'
    ))
    assert audio[:4] == b'RIFF' and len(audio) > 128
finally:
    server.profile_for = original_profile_for
    server.resolve_voice_reference = original_resolve_reference
    server.load_cosyvoice_model = original_load_model

print('PASS v10.10.1 Neural TTS server regression: health, 41 profiles, CORS Local Network Access, missing-reference and path traversal guards, and CosyVoice3 prompt_wav inference adapter contract.')
