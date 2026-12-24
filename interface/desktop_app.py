# -*- coding: utf-8 -*-
"""
Point d'entree Desktop Windows autonome pour OBU Monitor (Supervision de Flotte).
Demarre le serveur HTTP/MQTT local en arriere-plan (thread demon) et ouvre l'interface
dans une fenetre native Edge WebView2 sans console noire.
"""

import io
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request

import webview

import server


def _configure_safe_stdio():
    """Redirige stdout/stderr vers un fichier journal si l'app tourne en --noconsole (None sous Windows)."""
    if sys.stdout is not None and sys.stderr is not None:
        return None
    log_dir = server.get_data_dir()
    log_path = os.path.join(log_dir, "obu_monitor.log")
    try:
        if os.path.isfile(log_path) and os.path.getsize(log_path) > 1024 * 1024:
            with open(log_path, "w", encoding="utf-8"):
                pass
        stream = open(log_path, "a", encoding="utf-8", buffering=1)
    except Exception:
        stream = io.StringIO()
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream
    return stream


def _find_available_port(preferred_port=8000):
    """Retourne preferred_port s'il est disponible sur 127.0.0.1, sinon un port local libre."""
    for candidate in (preferred_port, 0):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", candidate))
            return sock.getsockname()[1]
        except OSError:
            continue
        finally:
            try:
                sock.close()
            except Exception:
                pass
    return preferred_port


def _wait_for_http_ready(url, ready_event, timeout_s=15.0):
    """Attend que le serveur HTTP local reponde avec un code < 500."""
    deadline = time.monotonic() + timeout_s
    ready_event.wait(timeout=min(5.0, timeout_s))
    while time.monotonic() < deadline:
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=1.5) as resp:
                if 200 <= resp.status < 500:
                    return True
        except (urllib.error.URLError, OSError, ValueError):
            time.sleep(0.15)
    return False


def main():
    log_stream = _configure_safe_stdio()
    port = _find_available_port(8000)
    ready_event = threading.Event()
    server_errors = []

    def _run_backend():
        try:
            server.start_server(host="127.0.0.1", port=port, block=True, ready_event=ready_event)
        except Exception as exc:
            server_errors.append(exc)
            ready_event.set()

    backend_thread = threading.Thread(target=_run_backend, name="OBUBackendThread", daemon=True)
    backend_thread.start()

    target_url = f"http://127.0.0.1:{port}/login.html"
    if not _wait_for_http_ready(target_url, ready_event, timeout_s=15.0):
        err_msg = f"Impossible de demarrer le serveur local sur {target_url}."
        if server_errors:
            err_msg += f"\nDetail : {server_errors[0]}"
        raise RuntimeError(err_msg)

    # Autorise le telechargement natif (exports JSON/rapports) via Edge WebView2
    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

    localization = {
        "global.quitConfirmation": "Voulez-vous vraiment fermer OBU Monitor ?",
        "windows.fileFilter.allFiles": "Tous les fichiers",
    }

    icon_candidate = server.get_resource_path(os.path.join("assets", "images", "obu_monitor.ico"))
    icon_path = icon_candidate if os.path.isfile(icon_candidate) else None
    local_app = os.environ.get("LOCALAPPDATA")
    storage_dir = (
        os.path.join(local_app, "OBU_Monitor", "webview_cache")
        if local_app
        else os.path.join(server.get_data_dir(), ".webview_cache")
    )
    os.makedirs(storage_dir, exist_ok=True)

    window = webview.create_window(
        "OBU Monitor - Supervision de flotte",
        target_url,
        width=1366,
        height=820,
        min_size=(1024, 680),
        confirm_close=True,
        localization=localization,
    )

    def _on_closed():
        server.stop_server()

    window.events.closed += _on_closed

    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=storage_dir,
            localization=localization,
            icon=icon_path,
        )
    finally:
        server.stop_server()
        if log_stream is not None and hasattr(log_stream, "close"):
            try:
                log_stream.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
