"""Run from the package directory after building comms-call-recorder:test."""
import array
import base64
import cmath
import hashlib
import hmac
import json
from pathlib import Path
import subprocess
import time
import uuid

image = "comms-call-recorder:test"
network = "rec-" + uuid.uuid4().hex[:12]
containers = []


def docker(*args, data=None):
    return subprocess.check_output(["docker", *args], input=data, timeout=40)


def create(alias, *args):
    name = network + "-" + alias
    docker("create", "--name", name, "--network", network, "--network-alias", alias, *args)
    containers.append(name)
    return name


def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


def jwt(identity='recorder'):
    video = dict(roomJoin=True, room="demo", hidden=True, recorder=True,
                 canSubscribe=True, canPublish=False, canPublishData=False)
    claims = dict(iss="devkey", sub=identity, video=video, exp=int(time.time()) + 120)
    body = encode(b'{"alg":"HS256","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
    return (body + b"." + encode(hmac.digest(b"secret", body, "sha256"))).decode()


def wait_for(container, script):
    until = time.monotonic() + 30
    while time.monotonic() < until:
        result = subprocess.run(["docker", "exec", container, "sh", "-c", script],
                                capture_output=True, timeout=5)
        if result.returncode == 0:
            return
        time.sleep(0.25)
    raise RuntimeError(script, result.stderr)


def probe(rec, path):
    raw = docker("exec", rec, "ffprobe", "-v", "error", "-show_entries",
                 "stream=codec_name,duration:format=format_name", "-of", "json", path)
    result = json.loads(raw)
    stream, = result["streams"]
    print(path, stream, result["format"])
    assert result["format"]["format_name"] == "ogg"
    assert stream["codec_name"] == "opus" and float(stream["duration"]) > 1


def tone(rec, path, start, frequency):
    pcm = docker("exec", rec, "ffmpeg", "-v", "error", "-i", path, "-ss", str(start),
                 "-t", "0.25", "-ac", "1", "-ar", "8000", "-f", "s16le", "-")
    samples = array.array("h", pcm)
    assert len(samples) == 2000
    return abs(sum(x * cmath.exp(-2j * cmath.pi * frequency * i / 8000)
                   for i, x in enumerate(samples))) / len(samples)


def verify(rec, mock):
    def same(path, name):
        data = docker("exec", rec, "cat", path)
        assert data == docker("exec", mock, "cat", "/tmp/" + name)
        return data

    meta = json.loads(same("demo/metadata.json", "metadata.json"))
    print(json.dumps(meta, indent=2))
    assert meta["callId"] == meta["roomName"] == "demo"
    assert abs(time.time() * 1000 - meta["startedAtMs"]) < 90000
    tracks = meta["tracks"]
    assert [t["identity"] for t in tracks] == ["caller", "agent"]
    first, second = [t["startedAtMs"] / 1000 for t in tracks]
    assert 0 <= first < second - 0.6
    for t, hz in zip(tracks, [440, 880]):
        assert t["label"] == t["identity"].upper()
        assert t["file"] == t["identity"] + "-" + t["trackSid"] + ".ogg"
        path = "demo/tracks/" + t["file"]
        assert len(same(path, t["file"])) == t["bytes"]
        assert t["endedAtMs"] - t["startedAtMs"] == t["durationMs"] > 1000
        assert t["packetCount"] > 50
        probe(rec, path)
        assert tone(rec, path, 0.3, hz) > 400
    mix = "demo/call.ogg"
    assert len(same(mix, "call.ogg")) == meta["mixBytes"]
    probe(rec, mix)
    assert tone(rec, mix, first + 0.2, 440) > 200
    assert tone(rec, mix, first + 0.2, 880) < 50
    assert all(tone(rec, mix, second + 0.2, hz) > 200 for hz in [440, 880])
    print("PASS: delayed tones, byte-identical multipart retry, metadata and Ogg files")


def run():
    lk = create("livekit", "livekit/livekit-server:v1.14.0", "--dev", "--bind", "0.0.0.0")
    rec = create("recorder", "-e", "RECORDER_API_KEY=api-test", image, "--keep-files")
    mock = create("mock", "python:3.12-slim", "python", "/tmp/receiver.py")
    docker("cp", str(Path(__file__).with_name("receiver.py")), mock + ":/tmp/receiver.py")
    docker("start", lk, rec, mock)
    wait_for(rec, 'wget -qO- --header="Authorization: Bearer api-test" http://127.0.0.1:8091/health')
    publishers = []
    for identity, hz in [("caller", 440), ("agent", 880)]:
        path = "/tmp/" + identity + ".ogg"
        docker("exec", rec, "ffmpeg", "-v", "error", "-f", "lavfi", "-i",
               f"sine=frequency={hz}:sample_rate=48000:duration=12",
               "-ac", "2", "-c:a", "libopus", "-page_duration", "20000", path)
        pub = create(identity, "-e", "LIVEKIT_API_KEY=devkey", "-e", "LIVEKIT_API_SECRET=secret",
                     "-e", "LIVEKIT_URL=ws://livekit:7880", "livekit/livekit-cli:latest",
                     "room", "join", "--legacy-auth", "--identity", identity, "--publish", path,
                     "--exit-after-publish", "demo")
        docker("cp", "-", pub + ":/tmp", data=docker("cp", rec + ":" + path, "-"))
        publishers.append(pub)
    job = dict(callId="demo", roomName="demo", livekitUrl="ws://livekit:7880", token=jwt(),
               callbackUrl="http://mock:8000/api/calls/demo/recordings", callbackToken="callback-test",
               participantLabels=dict(caller="CALLER", agent="AGENT"))
    start = """import urllib.request,sys
req=urllib.request.Request('http://recorder:8091/recordings/start',sys.stdin.buffer.read(),
                           {'Authorization':'Bearer api-test','Content-Type':'application/json'})
for code in (202,200):
    with urllib.request.urlopen(req) as res:
        assert res.status==code, res.status
        print(res.read())
"""
    print(docker("exec", "-i", mock, "python", "-c", start, data=json.dumps(job).encode()).decode())
    docker("start", publishers[0])
    wait_for(rec, "test -s demo/tracks/caller-*.ogg")
    time.sleep(1)
    docker("start", publishers[1])
    wait_for(rec, "test -s demo/tracks/agent-*.ogg")
    print("Docker cgroup driver:", docker("info", "--format", "{{.CgroupDriver}}").decode())
    print(docker("stats", "--no-stream", rec).decode())
    print(docker("exec", rec, "ps", "-o", "pid,rss,comm").decode())
    print(docker("exec", rec, "grep", "VmRSS", "/proc/1/status").decode())
    cli = create("cli", "-e", "LIVEKIT_TOKEN=" + jwt("one-shot"), image,
                 "--room", "demo", "--url", "ws://livekit:7880", "--out", "/recordings")
    docker("start", cli)
    wait_for(cli, "test -s demo/tracks/caller-*.ogg && test -s demo/tracks/agent-*.ogg")
    time.sleep(1.5)
    assert docker("inspect", "-f", "{{.State.Running}}", publishers[0]).strip() == b"true"
    docker("stop", "--time", "30", cli)
    assert docker("wait", cli).strip() == b"0"
    docker("cp", "-", rec + ":/tmp", data=docker("cp", cli + ":/recordings/demo/call.ogg", "-"))
    probe(rec, "/tmp/call.ogg")
    print("PASS: one-shot CLI finalized on SIGTERM")
    wait_for(mock, "test -f /tmp/received")
    verify(rec, mock)


docker("network", "create", "--internal", network)
try:
    run()
except Exception:
    for container in containers:
        subprocess.run(["docker", "logs", "--tail", "12", container])
    raise
finally:
    if containers:
        docker("rm", "-f", *containers)
    docker("network", "rm", network)
    print("Removed", network)
