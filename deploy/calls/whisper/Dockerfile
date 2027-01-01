FROM python:3.12-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir faster-whisper==1.2.1 av==16.0.1 huggingface-hub==0.36.2 tokenizers==0.22.2 \
    fastapi==0.121.3 uvicorn==0.38.0 python-multipart==0.0.22
ARG WHISPER_MODEL=base
ENV HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_XET=1
RUN python -c 'import os; from faster_whisper.utils import download_model; download_model(os.environ["WHISPER_MODEL"], output_dir="/model")'
ENV HF_HUB_OFFLINE=1
COPY server.py .
USER 65534:65534
EXPOSE 8000
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
