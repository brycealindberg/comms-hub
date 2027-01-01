#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077

exec python3 - "$@" 3<&0 <<'PY'
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
from string import Template
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(prog="./bootstrap.sh")
parser.add_argument("--network", choices=["tailscale", "public"])
parser.add_argument("--auto", action="store_true", help="Find this computer on Tailscale or ask for its address")
parser.add_argument("--domain", help="Web Phone hostname without https://")
parser.add_argument("--ip", help="IPv4 address for calls")
parser.add_argument("--dry-run", action="store_true", help="Preview setup without writing files")
args = parser.parse_args()
sys.stdin = os.fdopen(3)
tailnet = ipaddress.ip_network("100.64.0.0/10")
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


def tailscale_address():
    try:
        status = json.loads(subprocess.check_output(
            ["tailscale", "status", "--json"], stderr=subprocess.DEVNULL, timeout=5))
        if status.get("BackendState", "Running") != "Running":
            return None, None
        node = status["Self"]
        addresses = node.get("TailscaleIPs") or status.get("TailscaleIPs", [])
        for address in addresses:
            if ipaddress.ip_address(address) in tailnet:
                return node.get("DNSName", "").rstrip(".").lower(), address
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return None, None


def ask(question):
    if not sys.stdin.isatty():
        parser.error("Pass --network tailscale or --network public with --domain HOST --ip IPV4.")
    print(question, file=sys.stderr, end=" ", flush=True)
    answer = sys.stdin.readline().strip()
    if not answer:
        parser.error("No answer received. Run setup again when you have the details.")
    return answer


defaults = parse(Path(".env.example").read_text())
source = (env if env.exists() else Path(".env.example")).read_text()
saved_values = parse(source)
values = {**defaults, **saved_values}
if env.exists() and "COMMS_CALLS_REQUIRE_CONFIRMATION" not in saved_values:
    values["COMMS_CALLS_REQUIRE_CONFIRMATION"] = "false" if values["COMMS_CALLS_CONSENT"] == "off" else "true"
network = args.network
domain = args.domain or os.getenv("CALLS_DOMAIN")
address = args.ip or os.getenv("CALLS_NODE_IP")
if not args.auto:
    network = network or values["COMMS_CALLS_NETWORK"]
    domain = domain or values["CALLS_DOMAIN"]
    address = address or values["CALLS_NODE_IP"]
else:
    saved = values["COMMS_CALLS_NETWORK"]
    if env.exists() and (values["CALLS_DOMAIN"], values["CALLS_NODE_IP"]) != (
        defaults["CALLS_DOMAIN"], defaults["CALLS_NODE_IP"]
    ):
        network = network or saved
        if network == saved:
            domain = domain or values["CALLS_DOMAIN"]
            address = address or values["CALLS_NODE_IP"]
    if network != "public" and not (network and domain and address):
        dns, ipv4 = tailscale_address()
        if ipv4:
            network = "tailscale"
            domain = domain or dns
            address = address or ipv4
    if not network:
        if args.dry_run and not sys.stdin.isatty() and not (domain or address):
            print("Setup would ask you to choose private Tailscale or a public domain and enter the server address.")
            sys.exit(0)
        choice = ask("Who can reach this phone? Enter 1 for private Tailscale or 2 for a public domain.")
        network = {"1": "tailscale", "2": "public"}.get(choice, choice.lower())
    if network in ("tailscale", "public"):
        kind = "Tailscale" if network == "tailscale" else "public"
        if not domain and not address:
            pair = ask(f"What are this computer's {kind} hostname and IPv4 address? Separate them with a space.").split()
            if len(pair) != 2:
                parser.error("Enter the hostname followed by a space and the IPv4 address.")
            domain, address = pair
        elif not domain:
            domain = ask(f"What is this computer's {kind} hostname, without https://?")
        elif not address:
            address = ask(f"What is this computer's {kind} IPv4 address?")
if network not in ("tailscale", "public"):
    parser.error("Choose --network tailscale or --network public")
values["COMMS_CALLS_NETWORK"] = network
values["CALLS_DOMAIN"] = domain
if len(domain) > 253 or "." not in domain or any(
    not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
    for label in domain.split(".")
):
    parser.error("Set CALLS_DOMAIN to a DNS name without a scheme or path")
try:
    ip = ipaddress.IPv4Address(address)
except ValueError:
    parser.error("Set CALLS_NODE_IP to the server's advertised IPv4 address")
private = network == "tailscale"
if private and ip not in tailnet:
    parser.error("Tailscale requires the local tailnet IPv4 address")
if not private and (ip in tailnet or ip.is_loopback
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
    "COMMS_CALLS_REQUIRE_CONFIRMATION": ("true", "false"),
    "COMMS_CALLS_AUTO_RECORD": ("true", "false"),
    "COMMS_CALLS_CONSENT": ("off", "beep", "announcement"),
    "WHISPER_MODEL": ("base", "small"),
}.items():
    if values[key] not in choices:
        parser.error(f"{key} must be one of {', '.join(choices)}")

if args.dry_run:
    print(f"Would prepare {network} calls at https://{domain}/ using {ip}. No files changed.")
    sys.exit(0)

for key, default in defaults.items():
    if default == "REPLACE_ME" and values[key] in ("", default):
        values[key] = secrets.token_hex(32)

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
if args.auto:
    sys.exit(0)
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
