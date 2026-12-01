"""Install an SSH public key after one interactive password login.

Requires Python 3.10+, paramiko and cryptography. The password is never saved.
"""

import argparse
import getpass
import os
from pathlib import Path, PurePosixPath
import shlex
import sys

import paramiko
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def prompt(value: str | None, label: str, default: str | None = None) -> str:
    if value:
        return value
    suffix = f" [{default}]" if default else ""
    answer = input(f"{label}{suffix}: ").strip()
    return answer or (default or "")


def generate_key(path: Path, passphrase: str) -> None:
    if path.exists() or path.with_suffix(".pub").exists():
        raise FileExistsError(f"Refusing to overwrite an existing key: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    key = Ed25519PrivateKey.generate()
    encryption = (serialization.BestAvailableEncryption(passphrase.encode())
                  if passphrase else serialization.NoEncryption())
    path.write_bytes(key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.OpenSSH,
        encryption,
    ))
    public_key = key.public_key().public_bytes(
        serialization.Encoding.OpenSSH,
        serialization.PublicFormat.OpenSSH,
    ).decode("ascii")
    path.with_suffix(".pub").write_text(
        f"{public_key} ai-scientist\n", encoding="ascii"
    )
    if os.name == "nt":
        import subprocess

        user = os.environ["USERNAME"]
        subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:R"],
            check=True, capture_output=True,
        )
    else:
        path.chmod(0o600)
    print(f"Created private key: {path}")
    print(f"Created public key:  {path.with_suffix('.pub')}")


def install_public_key(host: str, port: int, username: str, password: str, public_key: str) -> None:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    try:
        client.connect(host, port=port, username=username, password=password,
                       look_for_keys=False, allow_agent=False, timeout=15)
    except paramiko.SSHException as error:
        if "not found in known_hosts" not in str(error):
            raise
        print(f"First connection to {host}; inspect the host key before trusting it.")
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        client.connect(host, port=port, username=username, password=password,
                       look_for_keys=False, allow_agent=False, timeout=15)

    home_command = "printf %s \"$HOME\""
    _, stdout, stderr = client.exec_command(home_command, timeout=15)
    home = stdout.read().decode().strip()
    if stdout.channel.recv_exit_status() != 0 or not home.startswith("/"):
        raise RuntimeError(f"Cannot determine remote home: {stderr.read().decode().strip()}")
    authorized_keys = PurePosixPath(home) / ".ssh" / "authorized_keys"
    quoted = shlex.quote(str(authorized_keys))
    command = (
        f"umask 077 && mkdir -p {shlex.quote(str(authorized_keys.parent))} && "
        f"touch {quoted} && grep -qxF {shlex.quote(public_key)} {quoted} || "
        f"printf '%s\\n' {shlex.quote(public_key)} >> {quoted}"
    )
    _, stdout, stderr = client.exec_command(command, timeout=15)
    status = stdout.channel.recv_exit_status()
    if status != 0:
        raise RuntimeError(stderr.read().decode().strip() or "Failed to install public key")
    client.close()
    print("Public key installed. No password was saved.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--user")
    parser.add_argument("--key", type=Path)
    args = parser.parse_args()
    host = prompt(args.host, "Server address")
    port = int(prompt(str(args.port) if args.port else None, "SSH port", "22"))
    username = prompt(args.user, "Username", "root")
    key_path = args.key or Path.home() / ".ssh" / f"id_ed25519_{host.replace('.', '_')}"
    if not host or not 1 <= port <= 65535 or not username:
        parser.error("A valid server address, port and username are required")
    password = getpass.getpass("Login password (not saved): ")
    passphrase = getpass.getpass("Optional private-key passphrase (not saved): ")
    generate_key(key_path.expanduser().resolve(), passphrase)
    public_key = key_path.with_suffix(".pub").read_text(encoding="ascii").strip()
    install_public_key(host, port, username, password, public_key)
    print(f"\nTest with:\nssh -i \"{key_path}\" -p {port} {username}@{host}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, paramiko.SSHException) as error:
        print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)
