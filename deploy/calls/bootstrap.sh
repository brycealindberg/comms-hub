#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077

exec python3 - "$@" <<'PY'
import argparse
import ipaddress
import os
from pathlib import Path
import re
from string import Template
import subprocess
import tempfile

parser = argparse.ArgumentParser(prog="./bootstrap.sh")
parser.add_argument("--network", choices=["tailscale", "public"])
args = parser.parse_args()
env = Path(".env")
runtime = Path(".runtime")


def write(path, text):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        out.write(text)
    os.replace(out.name, path)


def parse(text):
    values = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not re.fullmatch(r"[A-Z][A-Z0-9_]*", key) or key in values:
            parser.error("Use a single KEY=value line per setting in .env")
        if not re.fullmatch(r"[A-Za-z0-9_:@./+=-]*", value):
            parser.error(f"Use an unquoted single-line value for {key}")
        values[key] = value
    return values


defaults = parse(Path(".env.example").read_text())
source = (env if env.exists() else Path(".env.example")).read_text()
values = {**defaults, **parse(source)}
network = args.network or values["COMMS_CALLS_NETWORK"]
if network not in ("tailscale", "public"):
    parser.error("Choose --network tailscale or --network public")
values["COMMS_CALLS_NETWORK"] = network
domain = values["CALLS_DOMAIN"] = os.getenv("CALLS_DOMAIN", values["CALLS_DOMAIN"])
if len(domain) > 253 or "." not in domain or any(
    not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
    for label in domain.split(".")
):
    parser.error("Set CALLS_DOMAIN to a DNS name without a scheme or path")
try:
    ip = ipaddress.IPv4Address(os.getenv("CALLS_NODE_IP", values["CALLS_NODE_IP"]))
except ValueError:
    parser.error("Set CALLS_NODE_IP to the server's advertised IPv4 address")
private = network == "tailscale"
if private and ip not in ipaddress.ip_network("100.64.0.0/10"):
    parser.error("Tailscale requires the local tailnet IPv4 address")
if not private and (ip in ipaddress.ip_network("100.64.0.0/10") or ip.is_loopback
                    or ip.is_unspecified or ip.is_multicast):
    parser.error("Public mode requires the VPS IPv4 address")
values.update(
    CALLS_NODE_IP=str(ip),
    CALLS_BIND_IP=str(ip) if private else "0.0.0.0",
    CALLS_HTTP_BIND="127.0.0.1:8080" if private else "0.0.0.0:80",
    CALLS_HTTPS_BIND="127.0.0.1:8443" if private else "0.0.0.0:443",
)
for key, choices in {
    "SIP_ALLOW_PRIVATE": ("true", "false"),
    "COMMS_CALLS_AUTO_RECORD": ("true", "false"),
    "COMMS_CALLS_CONSENT": ("off", "beep", "announcement"),
    "WHISPER_MODEL": ("base", "small"),
}.items():
    if values[key] not in choices:
        parser.error(f"{key} must be one of {', '.join(choices)}")

for key, default in defaults.items():
    if default == "REPLACE_ME" and values[key] in ("", default):
        values[key] = subprocess.check_output(["openssl", "rand", "-hex", "32"], text=True).strip()

render = dict(values, CADDY_SITE="http://:80" if private else domain)
templates = {p.stem: Template(p.read_text()).substitute(render) for p in Path(".").glob("*.tmpl")}
runtime.mkdir(exist_ok=True, mode=0o700)
lines = []
pending = values.copy()
for line in source.splitlines():
    key = line.partition("=")[0]
    lines.append(f"{key}={pending.pop(key)}" if key in pending else line)
lines.extend(f"{key}={value}" for key, value in pending.items())
write(env, "\n".join(lines) + "\n")
for name, text in templates.items():
    write(runtime / name, text)
(runtime / "whatsapp").mkdir(exist_ok=True, mode=0o700)

print(f"Rendered {network} configuration in {Path.cwd()}.")
if domain == "calls.example.com" or str(ip) == "100.64.0.10":
    print("Replace example CALLS_DOMAIN and CALLS_NODE_IP in .env and run ./bootstrap.sh again.")
print("Run from deploy/calls after installing the calls-enabled Hub, Web Phone and recorder sources:")
compose = "docker compose --env-file .env -f docker-compose.calls.yml --profile calls --profile public-tls"
print(compose + " up -d --build --wait")
print(compose + " ps")
if private:
    print("tailscale serve --bg http://127.0.0.1:8080")
print(f"Open https://{domain}/ as operator using WEB_PHONE_PASSWORD from .env")
PY
