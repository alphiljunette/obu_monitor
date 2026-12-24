"""
Script de test & passerelle pour injecter la telemetrie du boitier OBU
dans la plateforme Vigie (http://localhost:8000).

Utilise la geolocalisation active du serveur (GET /api/v1/system/location)
ou les arguments --lat / --lon fournis en ligne de commande (aucune coordonnee fixe).
"""

import argparse
import json
import time
import urllib.request
from datetime import datetime, timezone

BASE_URL = "http://localhost:8000"
API_URL = f"{BASE_URL}/api/v1/telemetry"


def get_initial_location():
    try:
        with urllib.request.urlopen(f"{BASE_URL}/api/v1/system/location", timeout=3) as resp:
            loc = json.loads(resp.read().decode("utf-8"))
            if loc.get("latitude") is not None and loc.get("longitude") is not None:
                return float(loc["latitude"]), float(loc["longitude"])
    except Exception:
        pass
    return None, None


def send_point(vid, lat, lon, v_can, v_gnss, differe=False, ts_str=None, sim_mode="sim"):
    if not ts_str:
        ts_str = datetime.now(timezone.utc).isoformat()

    payload = {
        "device_id": vid,
        "id_vehicule": vid,
        "mode": sim_mode,
        "timestamp_capture": ts_str,
        "lat": round(lat, 6) if lat is not None else None,
        "lon": round(lon, 6) if lon is not None else None,
        "vitesse_can": round(v_can, 1),
        "vitesse_gnss": round(v_gnss, 1) if v_gnss is not None else None,
        "differe": differe,
    }

    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(API_URL, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as resp:
            mode = "STORE & FORWARD (DIFFERE)" if differe else "TEMPS REEL"
            print(f"[{mode}] {vid} | Vitesse: {v_can} km/h | Lat: {lat}, Lon: {lon} -> HTTP {resp.status}")
    except Exception as e:
        print(f"[ERREUR] Impossible de joindre {API_URL} : {e}")


def run_scenario(lat, lon, vid, sim_mode="sim"):
    print("=" * 70)
    print(f"  SCENARIO DE DEMONSTRATION VIGIE ({sim_mode.upper()}) : TEMPS REEL & ZONE BLANCHE")
    print("=" * 70)

    for i in range(5):
        if lat is not None and lon is not None:
            lat += 0.0005
            lon += 0.0005
        send_point(vid, lat, lon, 42.0 + i, 42.5 + i, differe=False, sim_mode=sim_mode)
        time.sleep(1.5)

    for i in range(3):
        if lat is not None and lon is not None:
            lat += 0.0008
            lon += 0.0008
        send_point(vid, lat, lon, 62.0 + i * 2, 61.5 + i * 2, differe=False, sim_mode=sim_mode)
        time.sleep(1.5)

    offline_buffer = []
    for i in range(3):
        if lat is not None and lon is not None:
            lat += 0.001
            lon += 0.001
        ts_capture = datetime.now(timezone.utc).isoformat()
        offline_buffer.append((lat, lon, 68.0 + i, 67.5 + i, ts_capture))
        time.sleep(1.0)

    for pt in offline_buffer:
        send_point(vid, pt[0], pt[1], pt[2], pt[3], differe=True, ts_str=pt[4], sim_mode=sim_mode)
        time.sleep(0.5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Injecteur de telemetrie Vigie")
    parser.add_argument("--lat", type=float, default=None, help="Latitude de depart (optionnelle)")
    parser.add_argument("--lon", type=float, default=None, help="Longitude de depart (optionnelle)")
    parser.add_argument("--vehicle", default="BAJAJ-SIM-01", help="Identifiant du vehicule")
    parser.add_argument("--mode", choices=["sim", "prod"], default="sim", help="Contexte cible (sim ou prod)")
    args = parser.parse_args()

    lat0, lon0 = args.lat, args.lon
    if lat0 is None or lon0 is None:
        lat0, lon0 = get_initial_location()
    run_scenario(lat0, lon0, args.vehicle, args.mode)
