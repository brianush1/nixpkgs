#!@python@
import base64
import fcntl
import hashlib
import os
import re
import subprocess
import sys
import tempfile
from email.parser import Parser
from pathlib import Path


REPO = "@repo@"
PACKAGE = "@pname@"
DISPLAY_NAME = "@displayName@"
RELEASE_FILE = "@releaseFile@"
ARCH = "@arch@"
BUNDLED = Path("@bundled@")
LAUNCHER = Path(__file__).resolve().parents[1]
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)+")


def download(path):
    return subprocess.run(
        [
            "@curl@",
            "--disable",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--max-time",
            "5",
            "--max-filesize",
            "1048576",
            f"{REPO}/{path}",
        ],
        stdout=subprocess.PIPE,
        check=True,
    ).stdout


def verified_release():
    keyring = LAUNCHER / "libexec" / f"{PACKAGE}-keyring.gpg"
    verify = ["@gpgv@", "--keyring", str(keyring)]
    release = download(f"dists/stable/{RELEASE_FILE}")
    if RELEASE_FILE == "Release":
        with tempfile.NamedTemporaryFile() as signature:
            signature.write(download("dists/stable/Release.gpg"))
            signature.flush()
            subprocess.run(
                [*verify, signature.name, "-"],
                input=release,
                capture_output=True,
                check=True,
            )
        return release.decode()

    return subprocess.run(
        [*verify, "--output", "-", "-"],
        input=release,
        capture_output=True,
        check=True,
    ).stdout.decode()


def latest_release():
    release = verified_release()
    index = f"main/binary-{ARCH}/Packages"
    data = download(f"dists/stable/{index}")
    digest = hashlib.sha256(data).hexdigest()
    checksums = Parser().parsestr(release)["SHA256"] or ""
    if [digest, str(len(data)), index] not in [
        line.split() for line in checksums.splitlines()
    ]:
        raise ValueError("package index differs from the signed release")

    candidates = []
    for stanza in data.decode().strip().split("\n\n"):
        package = Parser().parsestr(stanza)
        if package["Package"] != PACKAGE or package["Architecture"] != ARCH:
            continue
        version = package["Version"]
        if not VERSION.fullmatch(version or ""):
            raise ValueError(f"unrecognized {DISPLAY_NAME} version")
        filename = f"pool/main/{PACKAGE[0]}/{PACKAGE}/{PACKAGE}_{version}_{ARCH}.deb"
        if package["Filename"] != filename or not re.fullmatch(
            "[a-f0-9]{64}", package["SHA256"] or ""
        ):
            raise ValueError(f"invalid {DISPLAY_NAME} release metadata")
        sri = "sha256-" + base64.b64encode(bytes.fromhex(package["SHA256"])).decode()
        candidates.append(
            (tuple(map(int, version.split("."))), version, f"{REPO}/{filename}", sri)
        )
    if not candidates:
        raise ValueError(f"no {DISPLAY_NAME} release for {ARCH}")
    return max(candidates)


def installed(current):
    target = current.resolve()
    match = re.fullmatch(rf"[a-z0-9]{{32}}-{re.escape(PACKAGE)}-([0-9.]+)", target.name)
    if (
        target.parent == BUNDLED.parent
        and match
        and VERSION.fullmatch(match[1])
        and (target / "bin" / PACKAGE).is_file()
    ):
        if tuple(map(int, match[1].split("."))) >= tuple(
            map(int, "@version@".split("."))
        ):
            return target, match[1]
    return BUNDLED, "@version@"


def select_release():
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    state = state / f"{PACKAGE}-nix" / LAUNCHER.name
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    current = state / "current"
    with (state / "update.lock").open("a") as lock:
        # Concurrent desktop activations must open the same release.
        fcntl.flock(lock, fcntl.LOCK_EX)
        selected, version = installed(current)
        try:
            number, latest, url, sri = latest_release()
            if number > tuple(map(int, version.split("."))):
                print(
                    f"{DISPLAY_NAME}: installing {latest}", file=sys.stderr, flush=True
                )
                # nix-build registers a per-user GC root after a successful build.
                subprocess.run(
                    [
                        "@nixBuild@",
                        "@releaseExpr@",
                        "--out-link",
                        str(current),
                        "--argstr",
                        "nixpkgs",
                        "@nixpkgs@",
                        "--argstr",
                        "system",
                        "@system@",
                        "--argstr",
                        "name",
                        f"{PACKAGE}_{ARCH}.deb",
                        "--argstr",
                        "version",
                        latest,
                        "--argstr",
                        "url",
                        url,
                        "--argstr",
                        "hash",
                        sri,
                    ],
                    check=True,
                    stdout=sys.stderr,
                )
                selected, _ = installed(current)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"{DISPLAY_NAME} update skipped: {error}", file=sys.stderr)
    return selected


if __name__ == "__main__":
    try:
        app = select_release()
    except (OSError, RuntimeError) as error:
        print(f"{DISPLAY_NAME} update state unavailable: {error}", file=sys.stderr)
        app = BUNDLED
    binary = app / "bin" / PACKAGE
    os.execv(binary, [str(binary), *sys.argv[1:]])
