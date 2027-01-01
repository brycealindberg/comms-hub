"""Single-model, CPU-only transcription for internal CommsHub clients."""

import os
from contextlib import asynccontextmanager
from threading import Lock
from typing import Annotated, Literal

from av.error import FFmpegError
from fastapi import FastAPI, Form, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse
from faster_whisper import WhisperModel


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.model = WhisperModel(
        os.getenv("WHISPER_MODEL_PATH", "/model"),
        device="cpu",
        compute_type="int8",
        cpu_threads=2,
        local_files_only=True,
    )
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
inference = Lock()


@app.get("/health")
async def health():
    return {"ok": True}


@app.post("/v1/transcribe")
def transcribe(
    file: UploadFile,
    language: Annotated[str | None, Form()] = None,
    response_format: Annotated[Literal["verbose_json", "json", "text"], Form()] = "json",
):
    if not file.size:
        raise HTTPException(400, "Empty audio file")
    if file.size > 64 * 1024 * 1024:
        raise HTTPException(413, "Split tracks larger than 64 MiB")
    try:
        with inference:
            chunks, info = app.state.model.transcribe(file.file, language=language or None)
            segments = [
                {"start": chunk.start, "end": chunk.end, "text": chunk.text.strip()}
                for chunk in chunks
            ]
    except (FFmpegError, ValueError, EOFError) as error:
        raise HTTPException(400, "Invalid audio or language") from error

    text = " ".join(segment["text"] for segment in segments).strip()
    if response_format == "text":
        return PlainTextResponse(text)
    result = {"text": text, "language": info.language, "duration": info.duration}
    if response_format == "verbose_json":
        result["segments"] = segments
    return result
