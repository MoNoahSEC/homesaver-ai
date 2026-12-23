"""HomeSaver AI - Hardened Cloudflare Tunnel Launcher (fixes H-02, L-05)."""
import os
import re
import subprocess
import sys
import time

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
URL_FILE = os.path.join(BASE_DIR, "current_tunnel_url.txt")
CONFIG_FILE = os.path.join(BASE_DIR, "tunnel_config.txt")
CF_URL_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def load_tunnel_config() -> dict:
    cfg = {
        "CLOUDFLARE_TUNNEL_TOKEN": os.environ.get("CLOUDFLARE_TUNNEL_TOKEN", "").strip(),
        "NAMED_TUNNEL_URL": os.environ.get("HOMESAVER_PUBLIC_URL", "").strip(),
    }
    if not os.path.exists(CONFIG_FILE):
        return cfg
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip().upper()
                v = v.strip()
                if k in cfg and v and not cfg[k]:
                    cfg[k] = v
    except Exception:
        pass
    return cfg


def save_url(url: str):
    try:
        with open(URL_FILE, "w", encoding="utf-8") as f:
            f.write(url.strip())
    except Exception:
        pass


def copy_to_clipboard(text: str):
    if sys.platform != "win32":
        return
    try:
        p = subprocess.Popen(["clip"], stdin=subprocess.PIPE)
        p.communicate(input=text.encode("utf-8"), timeout=2)
    except Exception:
        pass


def print_clear_banner(url: str, is_named: bool = False):
    bar = "=" * 64
    kind = "NAMED PERMANENT TUNNEL" if is_named else "QUICK TUNNEL (EPHEMERAL)"
    print("\n" + bar, flush=True)
    print(f"   HOMESAVER AI - CLOUDFLARE {kind}", flush=True)
    print(bar, flush=True)
    print(f"\n   >>>  {url}  <<<\n", flush=True)
    if not is_named:
        print("   [NOTE] Quick Tunnel URLs change on restart (push re-subscribes automatically).", flush=True)
        print("   [TIP]  Set CLOUDFLARE_TUNNEL_TOKEN in tunnel_config.txt for a permanent hostname.", flush=True)
    print("   [OK] Synced inside Dashboard -> Phone button.", flush=True)
    print("   Press Ctrl+C to stop cleanly.", flush=True)
    print(bar + "\n", flush=True)


def _terminate_proc(proc):
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
    except Exception:
        pass


def main():
    save_url("")
    cfg = load_tunnel_config()
    token = cfg["CLOUDFLARE_TUNNEL_TOKEN"]
    named_url = cfg["NAMED_TUNNEL_URL"]

    if token:
        cmd = ["cloudflared", "tunnel", "run", "--protocol", "http2", "--token", token]
        print("[Cloudflare] Starting Named Permanent Tunnel (HTTP/2)...", flush=True)
        if named_url:
            save_url(named_url)
            copy_to_clipboard(named_url)
            print_clear_banner(named_url, is_named=True)
    else:
        cmd = ["cloudflared", "tunnel", "--protocol", "http2", "--url", "http://localhost:8080"]
        print("[Cloudflare] Starting Cloudflare Quick Tunnel (HTTP/2)...", flush=True)
        print("[Cloudflare] Waiting for your live HTTPS link...\n", flush=True)

    proc = None
    try:
        while True:
            shown = False
            proc = None
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                )
                for line in proc.stdout:
                    m = CF_URL_RE.search(line)
                    if m and not shown and not token:
                        url = m.group(0)
                        shown = True
                        save_url(url)
                        copy_to_clipboard(url)
                        print_clear_banner(url, is_named=False)
                    elif "ERR" in line or "failed" in line.lower():
                        print("[Cloudflare] " + line.strip(), flush=True)
                proc.wait()
            except FileNotFoundError:
                print("[ERROR] cloudflared not found! Install Cloudflare Tunnel first.", flush=True)
                sys.exit(1)
            except Exception as exc:
                print(f"[Cloudflare] Error: {exc}", flush=True)
            finally:
                _terminate_proc(proc)
                proc = None

            print("[Cloudflare] Tunnel disconnected - reconnecting in 3 seconds...", flush=True)
            time.sleep(3)
    except KeyboardInterrupt:
        print("\n[Cloudflare] Stopping tunnel cleanly...", flush=True)
    finally:
        _terminate_proc(proc)
        save_url("")


if __name__ == "__main__":
    main()
