# -*- coding: utf-8 -*-
"""
Script de compilation automatique du logiciel Windows autonome OBU_Monitor.exe
via PyInstaller + pywebview (Edge WebView2, sans fenetre console).
"""

import importlib.util
import math
import os
import shutil
import subprocess
import sys


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(BASE_DIR, "dist")
BUILD_DIR = os.path.join(BASE_DIR, "build")
APP_NAME = "OBU_Monitor"
SPEC_FILE = os.path.join(BASE_DIR, f"{APP_NAME}.spec")
ICON_PATH = os.path.join(BASE_DIR, "assets", "images", "obu_monitor.ico")


def ensure_dependencies():
    """Installe pywebview, pyinstaller et pillow si absents."""
    required = {
        "webview": "pywebview",
        "PyInstaller": "pyinstaller",
        "PIL": "pillow",
    }
    missing = [pkg for mod, pkg in required.items() if importlib.util.find_spec(mod) is None]
    if missing:
        print(f"[BUILD] Installation des dependances manquantes : {', '.join(missing)}...")
        subprocess.check_call([sys.executable, "-m", "pip", "install", *missing])


def generate_app_icon(ico_path):
    """Genere une icone .ico multi-tailles basee sur le logo vert OBU Monitor."""
    from PIL import Image, ImageDraw

    os.makedirs(os.path.dirname(ico_path), exist_ok=True)
    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Fond carre net (#0f766e) sans coins arrondis ni degrades
    margin = 12
    draw.rectangle(
        [margin, margin, size - margin, size - margin],
        fill=(15, 118, 110, 255),
    )

    cx, cy = size // 2, size // 2
    white = (255, 255, 255, 255)

    # Arcs symetriques de telemetrie radio (style Lucide #i-radio)
    for r, thick in ((54, 14), (88, 13)):
        bbox = [cx - r, cy - r, cx + r, cy + r]
        draw.arc(bbox, start=-42, end=42, fill=white, width=thick)
        draw.arc(bbox, start=138, end=222, fill=white, width=thick)
        # Embouts arrondis aux extremites des arcs
        for deg in (-42, 42, 138, 222):
            rad = math.radians(deg)
            px = cx + r * math.cos(rad)
            py = cy + r * math.sin(rad)
            cap_r = thick / 2.0
            draw.ellipse([px - cap_r, py - cap_r, px + cap_r, py + cap_r], fill=white)

    # Point central
    dot_r = 20
    draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=white)

    img.save(
        ico_path,
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"[BUILD] Icone generee : {ico_path}")


def cleanup_temp_artifacts():
    """Supprime les fichiers temporaires de compilation PyInstaller (build/ et *.spec)."""
    if os.path.isdir(BUILD_DIR):
        shutil.rmtree(BUILD_DIR, ignore_errors=True)
        print(f"[CLEAN] Dossier temporaire supprime : {BUILD_DIR}")
    if os.path.isfile(SPEC_FILE):
        try:
            os.remove(SPEC_FILE)
            print(f"[CLEAN] Fichier spec supprime : {SPEC_FILE}")
        except OSError as exc:
            print(f"[CLEAN] Impossible de supprimer {SPEC_FILE} : {exc}")


def build():
    ensure_dependencies()
    generate_app_icon(ICON_PATH)

    os.makedirs(DIST_DIR, exist_ok=True)
    entry_script = os.path.join(BASE_DIR, "desktop_app.py")

    data_entries = [
        ("login.html", "."),
        ("app.html", "."),
        ("admin.html", "."),
        ("manifest.json", "."),
        ("sw.js", "."),
        ("fleet_data.json", "."),
        (".env.example", "."),
        ("assets", "assets"),
    ]

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onefile",
        "--windowed",
        "--name",
        APP_NAME,
        "--icon",
        ICON_PATH,
        "--distpath",
        DIST_DIR,
        "--workpath",
        BUILD_DIR,
        "--specpath",
        BASE_DIR,
        "--hidden-import",
        "webview.platforms.edgechromium",
        "--hidden-import",
        "clr",
        "--hidden-import",
        "pythonnet",
    ]

    for src_rel, dst_rel in data_entries:
        src_abs = os.path.join(BASE_DIR, src_rel)
        if not os.path.exists(src_abs):
            raise FileNotFoundError(f"Ressource requise introuvable : {src_abs}")
        cmd.extend(["--add-data", f"{src_abs};{dst_rel}"])

    cmd.append(entry_script)

    print("[BUILD] Lancement de PyInstaller...")
    try:
        subprocess.check_call(cmd, cwd=BASE_DIR)
    finally:
        cleanup_temp_artifacts()

    exe_path = os.path.join(DIST_DIR, f"{APP_NAME}.exe")
    if not os.path.isfile(exe_path):
        raise RuntimeError(f"Executable introuvable apres compilation : {exe_path}")

    size_mb = os.path.getsize(exe_path) / (1024 * 1024)
    print(f"[BUILD SUCCES] Executable genere : {exe_path} ({size_mb:.2f} Mo)")
    return exe_path


if __name__ == "__main__":
    build()
