# Voice providers

Speech is disabled by default. Configure `voice` in the local, ignored hub config. For example, a self-hosted setup can use the following settings.

```json
{
  "voice": {
    "tts": {
      "provider": "http-custom",
      "ttsUrl": "http://127.0.0.1:8000/speech",
      "apiKeyEnv": "COMMS_TTS_KEY"
    },
    "presets": [
      { "id": "default", "label": "Default", "voiceIdEnv": "COMMS_VOICE_ID", "supportsExpressive": true }
    ],
    "stt": {
      "provider": "http-whisper",
      "whisperUrl": "http://127.0.0.1:8000/transcribe"
    }
  }
}
```

The first preset is the default. Keep voice IDs and keys in the environment. Health exposes only preset IDs, labels and expressive support. A TTS driver may also have its own fallback `voiceIdEnv`. Omit `apiKeyEnv` for a service without authentication. A configured key uses Bearer authentication by default, or set `apiKeyHeader` for a raw key header.

| Provider | Settings and format |
| --- | --- |
| TTS `http-custom` | POST JSON with `text`, `voiceId`, `expressive` and `format` set to `ogg-opus`. Return raw audio with a content type. Optional headers are `X-Duration-Ms` and `X-Waveform` (JSON number array). |
| TTS `elevenlabs` | Set a voice ID and API key. Uses the ElevenLabs speech endpoint with `xi-api-key` and requests Opus. |
| STT `http-whisper` | POST a multipart `file`. Return plain text or JSON with `text` or `transcript`. |
| TTS or STT `openai-compatible` | Set `baseUrl` and `model` for a compatible server. Defaults to the OpenAI API. |
| Either `none` | Explicitly disable the driver. If a driver is omitted, the legacy `media.ttsUrl` or `media.whisperUrl` still works. |

The hub submits text to TTS only after policy checks pass. It stores the returned bytes and reads duration from Ogg Opus timestamps when available. Missing duration and waveform data are represented by zero and an empty array. STT uploads inbound audio to the configured service when the adapter supports downloads or the bytes are cached. The transcript becomes searchable.

Use `prepare <threadId> --voice --text "..." [--expressive] [--voice-preset default]`. Review the audio at the authenticated attachment URL. Pass the original text hash and audio SHA-256 to `send` with the returned thread sequence. A changed thread, altered audio or expired preview requires a fresh prepare. A blocked prepare produces no audio. The adapter must implement byte-based cloud voice sends.
