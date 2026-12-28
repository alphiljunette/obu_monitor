import http.server
import html as html_lib
import json
import os
import smtplib
import sys
import socket
import struct
import threading
import time
import secrets
import math
import urllib.request
import urllib.error
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from urllib.parse import urlparse, parse_qs, parse_qsl, urlencode, urlunparse, unquote
from datetime import datetime, timezone

try:
    import serial
except ImportError:
    serial = None

try:
    import psycopg2
except ImportError:
    psycopg2 = None

PORT = int(os.environ.get("PORT", 8000))
WOKWI_PORT = 4000
# NOTE PRODUCTION : "broker.hivemq.com" est un broker public utilise uniquement pour les tests
# et la soutenance academique. En production reelle, configurer un broker prive authentifie
# et chiffre TLS (ex. Mosquitto prive ou HiveMQ Cloud) via les parametres de la plateforme.
MQTT_BROKER = "broker.hivemq.com"
MQTT_PORT = 1883
MQTT_TOPIC_PREFIX = "bajaj"
MQTT_TOPIC_TELEMETRY_WILD = f"{MQTT_TOPIC_PREFIX}/+/telemetry"
MQTT_TOPIC_HISTORY_WILD = f"{MQTT_TOPIC_PREFIX}/+/history"
MQTT_TOPIC_SIM_TELEMETRY_WILD = f"{MQTT_TOPIC_PREFIX}/sim/+/telemetry"
MQTT_TOPIC_SIM_HISTORY_WILD = f"{MQTT_TOPIC_PREFIX}/sim/+/history"
def get_resource_path(relative_path=""):
    """Retourne le chemin d'une ressource statique (sys._MEIPASS en .exe ou dossier script en dev)."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        base = sys._MEIPASS
    else:
        base = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(base, relative_path) if relative_path else base

def get_data_dir():
    """Retourne le dossier de persistance disque (a cote du .exe en mode autonome, ou dossier script en dev)."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))

BASE_DIR = get_resource_path()
DATA_DIR = get_data_dir()
DATA_FILE = os.path.join(DATA_DIR, "fleet_data.json")
BUNDLED_DATA_FILE = get_resource_path("fleet_data.json")
ENV_FILE = os.path.join(DATA_DIR, ".env")
RESET_TOKEN_TTL_S = 900  # 15 minutes

SMTP_ENV_KEYS = (
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "SMTP_FROM",
    "SMTP_USE_SSL",
    "SMTP_ADMIN_EMAIL",
)
_dotenv_loaded_keys = set()

def _sanitize_database_url(raw_url):
    """Nettoie DATABASE_URL : retire channel_binding=require et garantit sslmode=require."""
    dsn = str(raw_url or "").strip()
    if len(dsn) >= 2 and ((dsn[0] == '"' and dsn[-1] == '"') or (dsn[0] == "'" and dsn[-1] == "'")):
        dsn = dsn[1:-1].strip()
    if not dsn:
        return ""
    if dsn.startswith("postgres://"):
        dsn = "postgresql://" + dsn[len("postgres://"):]
    try:
        parsed = urlparse(dsn)
        if not parsed.scheme:
            return dsn
        params = [
            (k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True)
            if k.lower() != "channel_binding"
        ]
        host_low = str(parsed.hostname or "").lower()
        is_local = host_low in ("localhost", "127.0.0.1", "::1")
        has_sslmode = any(k.lower() == "sslmode" for k, _ in params)
        if not is_local and not has_sslmode:
            params.append(("sslmode", "require"))
        elif not is_local:
            params = [(k, ("require" if k.lower() == "sslmode" else v)) for k, v in params]
        clean_query = urlencode(params)
        return urlunparse((parsed.scheme, parsed.netloc, parsed.path, parsed.params, clean_query, parsed.fragment))
    except Exception:
        return dsn

def load_dotenv_file(env_path=None, override=False):
    """Charge automatiquement les variables d'environnement depuis .env (a cote de l'exe ou du script)."""
    candidates = [env_path] if env_path else [
        ENV_FILE,
        os.path.join(os.path.dirname(DATA_DIR), ".env"),
        os.path.join(os.path.dirname(DATA_DIR), "interface", ".env"),
        os.path.join(os.getcwd(), ".env"),
        os.path.join(os.getcwd(), "interface", ".env"),
        get_resource_path(".env"),
    ]
    loaded = []
    for path in candidates:
        if not path or not os.path.isfile(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                for raw_line in f:
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    if line.startswith("export "):
                        line = line[len("export "):].strip()
                    key, val = line.split("=", 1)
                    key = key.strip()
                    val = val.strip()
                    if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
                        val = val[1:-1]
                    if not key:
                        continue
                    if key == "DATABASE_URL" and val:
                        val = _sanitize_database_url(val)
                    existing = str(os.environ.get(key) or "").strip()
                    if not override and existing:
                        continue
                    os.environ[key] = val
                    if val:
                        _dotenv_loaded_keys.add(key)
                    loaded.append(key)
            break
        except Exception as exc:
            print(f"[ENV] Impossible de lire {path} : {exc}")
    return loaded

load_dotenv_file(override=False)

# Position géographique dynamique (aucune coordonnée codée en dur : fournie par navigateur ou GPS NEO-6M)
host_location = {
    "latitude": None,
    "longitude": None,
    "city": None,
    "detected": False,
    "source": None
}
# Position dynamique isolée pour le Banc de Test & Diagnostic (mode simulation)
sim_host_location = {
    "latitude": None,
    "longitude": None,
    "city": None,
    "detected": False,
    "source": None
}

def detect_host_location():
    """Initialise l'état de géolocalisation sans coordonnée fixe."""
    print("[LOCALISATION] Aucune coordonnée fixe : en attente de géolocalisation navigateur ou GPS matériel (NEO-6M).")

bridge_lock = threading.Lock()
bridge_socket = None
bridge_connected = False
bridge_connecting = False
bridge_last_error = None
bridge_last_attempt_at = None
bridge_last_error_log_at = 0
last_telemetry_at = None
active_vehicle_id = "BAJAJ-SIM-01"

storage_lock = threading.RLock()
neon_lock = threading.RLock()
_neon_conn = None
_neon_connected = False
_neon_schema_ready = False
_neon_last_error = None
_neon_last_error_log_at = 0.0
_neon_last_updated = {"prod": None, "sim": None}
_neon_last_sync_check_mono = 0.0
mqtt_lock = threading.Lock()
mqtt_socket = None
_stop_event = threading.Event()
_http_server = None
mqtt_connected = False
mqtt_last_error = None
mqtt_last_message_at = None
mqtt_last_error_log_at = 0
telemetry_dedup_lock = threading.Lock()
recent_telemetry_sigs = {}
sim_frames_lock = threading.Lock()
sim_raw_frames = []
SIM_RAW_FRAMES_MAX = 60

# Base de donnees pour la plateforme Vigie
DEFAULT_STATE = {
    "settings": {
        "limite_vitesse_kmh": 50,
        "tolerance_kmh": 0,
        "vitesse_reference": "can",
        "frequence_envoi_s": 30,
        "intervalle_sd_s": 5,
        "delai_arret_s": 60,
        "seuil_ecart_hall_gps_pct": 20.0,
        "actualisation_s": 1,
        "hors_ligne_apres_s": 35,
        "mqtt_broker": "broker.hivemq.com",
        "mqtt_port": 1883,
        "mqtt_topic_prefix": "bajaj"
    },
    "sim_settings": {
        "limite_vitesse_kmh": 50,
        "tolerance_kmh": 0,
        "vitesse_reference": "can",
        "frequence_envoi_s": 30,
        "intervalle_sd_s": 5,
        "delai_arret_s": 60,
        "seuil_ecart_hall_gps_pct": 20.0,
        "actualisation_s": 1,
        "hors_ligne_apres_s": 35,
        "mqtt_broker": "broker.hivemq.com",
        "mqtt_port": 1883,
        "mqtt_topic_prefix": "bajaj"
    },
    "users": {
        "admin": {
            "id": "admin",
            "username": "admin",
            "email": "admin@vigie.local",
            "password": "admin123",
            "role": "admin",
            "actif": True
        }
    },
    "vehicles": {},
    "sim_vehicles": {
        "BAJAJ-SIM-01": {
            "id_vehicule": "BAJAJ-SIM-01",
            "device_id": "BAJAJ-SIM-01",
            "nom": "Véhicule Test Wokwi-01",
            "plaque": "SIM-2026-TST",
            "plate": "SIM-2026-TST",
            "conducteur": "Banc de Test Wokwi",
            "driver": "Banc de Test Wokwi",
            "vitesse_max_kmh": 50.0,
            "speed_limit": 50.0,
            "imei": "BAJAJ-SIM-01",
            "id_boitier": "BAJAJ-SIM-01",
            "numero_sim": "SIM-WOKWI-01",
            "diametre_pneu_mm": 410.0,
            "nb_aimants": 4,
            "circonference_m": 1.2881,
            "resolution_spatiale_m": 0.32201,
            "facteur_kmh": 1.1592,
            "vitesse_prealerte_kmh": 45.0,
            "config_sync_status": "pending",
            "latitude": None,
            "longitude": None,
            "cle_api": "vg_bajaj_sim_01"
        }
    }
}

state = {
    "settings": dict(DEFAULT_STATE["settings"]),
    "sim_settings": dict(DEFAULT_STATE["sim_settings"]),
    "users": {k: dict(v) for k, v in DEFAULT_STATE["users"].items()},
    "vehicles": {k: dict(v) for k, v in DEFAULT_STATE["vehicles"].items()},
    "sim_vehicles": {k: dict(v) for k, v in DEFAULT_STATE["sim_vehicles"].items()},
    "unpaired_devices": {},
    "live": {},
    "tracks": {},
    "infractions": [],
    "sim_live": {},
    "sim_tracks": {},
    "sim_infractions": [],
    "pending_configs": {},
    "reset_requests": {}
}

def _ctx_keys(mode):
    """Retourne les cles de stockage isolees selon le contexte ('prod' ou 'sim')."""
    if str(mode or "prod").strip().lower() in ("sim", "simulation", "test", "wokwi"):
        return ("sim_vehicles", "sim_live", "sim_tracks", "sim_infractions", "sim_settings", "sim")
    return ("vehicles", "live", "tracks", "infractions", "settings", "prod")

def compute_obu_physics(diametre_pneu_mm=410.0, nb_aimants=4, vitesse_max_kmh=50.0):
    """Calcule la circonference P = pi*D, la resolution spatiale d0 = P/N,
    le facteur de conversion lineaire km/h et le seuil de pre-alerte (Vmax - 5 km/h)."""
    try:
        diam_mm = float(diametre_pneu_mm) if diametre_pneu_mm not in (None, "") else 410.0
    except (TypeError, ValueError):
        diam_mm = 410.0
    diam_mm = max(50.0, min(3000.0, diam_mm))
    try:
        aimants = int(nb_aimants) if nb_aimants not in (None, "") else 4
    except (TypeError, ValueError):
        aimants = 4
    aimants = max(1, min(64, aimants))
    try:
        vmax = float(vitesse_max_kmh) if vitesse_max_kmh not in (None, "") else 50.0
    except (TypeError, ValueError):
        vmax = 50.0
    vmax = max(5.0, min(250.0, vmax))

    diametre_m = diam_mm / 1000.0
    circonference_m = math.pi * diametre_m
    resolution_m = circonference_m / aimants
    facteur_kmh = 3.6 * resolution_m
    vitesse_prealerte = max(0.0, vmax - 5.0)
    return {
        "diametre_pneu_mm": round(diam_mm, 1),
        "diametre_m": round(diametre_m, 4),
        "nb_aimants": aimants,
        "circonference_m": round(circonference_m, 4),
        "resolution_spatiale_m": round(resolution_m, 5),
        "facteur_kmh": round(facteur_kmh, 4),
        "vitesse_max_kmh": round(vmax, 1),
        "vitesse_prealerte_kmh": round(vitesse_prealerte, 1),
    }

def enrich_vehicle_physics(veh, fallback_limit=50.0):
    """Met a jour les attributs physiques calcules sur une fiche vehicule."""
    vmax = veh.get("vitesse_max_kmh", veh.get("speed_limit"))
    if vmax in (None, ""):
        vmax = fallback_limit
    phys = compute_obu_physics(veh.get("diametre_pneu_mm", 410.0), veh.get("nb_aimants", 4), vmax)
    veh["diametre_pneu_mm"] = phys["diametre_pneu_mm"]
    veh["diametre_m"] = phys["diametre_m"]
    veh["nb_aimants"] = phys["nb_aimants"]
    veh["circonference_m"] = phys["circonference_m"]
    veh["resolution_spatiale_m"] = phys["resolution_spatiale_m"]
    veh["facteur_kmh"] = phys["facteur_kmh"]
    veh["vitesse_max_kmh"] = phys["vitesse_max_kmh"]
    veh["speed_limit"] = phys["vitesse_max_kmh"]
    veh["vitesse_prealerte_kmh"] = phys["vitesse_prealerte_kmh"]
    veh.setdefault("numero_sim", "")
    veh.setdefault("config_sync_status", "pending")
    return veh

def _apply_mqtt_settings(reconnect=False):
    """Synchronise la configuration MQTT active depuis state['settings'] et force une reconnexion si modifiee."""
    global MQTT_BROKER, MQTT_PORT, MQTT_TOPIC_PREFIX
    global MQTT_TOPIC_TELEMETRY_WILD, MQTT_TOPIC_HISTORY_WILD
    global MQTT_TOPIC_SIM_TELEMETRY_WILD, MQTT_TOPIC_SIM_HISTORY_WILD
    global mqtt_socket, mqtt_connected
    s = state.get("settings", {})
    new_broker = str(s.get("mqtt_broker") or "broker.hivemq.com").strip() or "broker.hivemq.com"
    try:
        new_port = int(s.get("mqtt_port") or 1883)
    except (TypeError, ValueError):
        new_port = 1883
    if new_port < 1 or new_port > 65535:
        new_port = 1883
    new_prefix = str(s.get("mqtt_topic_prefix") or "bajaj").strip().strip("/") or "bajaj"

    changed = (new_broker != MQTT_BROKER) or (new_port != MQTT_PORT) or (new_prefix != MQTT_TOPIC_PREFIX)
    MQTT_BROKER = new_broker
    MQTT_PORT = new_port
    MQTT_TOPIC_PREFIX = new_prefix
    MQTT_TOPIC_TELEMETRY_WILD = f"{MQTT_TOPIC_PREFIX}/+/telemetry"
    MQTT_TOPIC_HISTORY_WILD = f"{MQTT_TOPIC_PREFIX}/+/history"
    MQTT_TOPIC_SIM_TELEMETRY_WILD = f"{MQTT_TOPIC_PREFIX}/sim/+/telemetry"
    MQTT_TOPIC_SIM_HISTORY_WILD = f"{MQTT_TOPIC_PREFIX}/sim/+/history"

    if reconnect and changed:
        with mqtt_lock:
            sock = mqtt_socket
            mqtt_socket = None
            mqtt_connected = False
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
        print(f"[MQTT CONFIG] Nouvelle cible MQTT : {MQTT_BROKER}:{MQTT_PORT} ({MQTT_TOPIC_PREFIX}/+/...)")

def _storage_paths():
    """Retourne les chemins des fichiers de persistance disque separes (Prod & Sim) a cote de DATA_FILE."""
    base_dir = os.path.dirname(os.path.abspath(DATA_FILE))
    return (
        os.path.join(base_dir, "prod_storage.json"),
        os.path.join(base_dir, "sim_storage.json"),
    )

def _atomic_write_json(path, payload):
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
    os.replace(tmp_path, path)

def _get_database_url():
    return _sanitize_database_url(os.environ.get("DATABASE_URL") or "")

def _neon_is_enabled():
    return bool(_get_database_url() and psycopg2 is not None)

def _log_neon_error_throttled(msg):
    global _neon_last_error, _neon_last_error_log_at
    _neon_last_error = msg
    now_m = time.monotonic()
    if now_m - _neon_last_error_log_at >= 15.0:
        _neon_last_error_log_at = now_m
        print(f"[NEON] {msg}")

def _close_neon_connection():
    global _neon_conn, _neon_connected
    conn = _neon_conn
    _neon_conn = None
    _neon_connected = False
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass

def _get_neon_connection():
    """Retourne une connexion PostgreSQL Neon active (SSL) ou None si hors-ligne / non configuree."""
    global _neon_conn, _neon_connected, _neon_schema_ready, _neon_last_error
    dsn = _get_database_url()
    if not dsn:
        _neon_connected = False
        _neon_last_error = "DATABASE_URL non defini"
        return None
    if psycopg2 is None:
        _neon_connected = False
        _neon_last_error = "Driver psycopg2 indisponible"
        return None
    with neon_lock:
        if _neon_conn is not None and not getattr(_neon_conn, "closed", 1):
            return _neon_conn
        connect_kwargs = {"connect_timeout": 5}
        low_dsn = dsn.lower()
        if "sslmode=" not in low_dsn and "localhost" not in low_dsn and "127.0.0.1" not in low_dsn:
            connect_kwargs["sslmode"] = "require"
        try:
            conn = psycopg2.connect(dsn, **connect_kwargs)
            conn.autocommit = False
            if not _neon_schema_ready:
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        CREATE TABLE IF NOT EXISTS obu_state (
                            store_key TEXT PRIMARY KEY,
                            payload JSONB NOT NULL,
                            updated_at TIMESTAMPTZ DEFAULT NOW()
                        )
                        """
                    )
                conn.commit()
                _neon_schema_ready = True
            was_connected = _neon_connected
            _neon_conn = conn
            _neon_connected = True
            _neon_last_error = None
            if not was_connected:
                print("[NEON] Connecté avec succès à PostgreSQL")
            return conn
        except Exception as err:
            _close_neon_connection()
            _log_neon_error_throttled(f"Erreur de connexion PostgreSQL (repli JSON local) : {err}")
            return None

def _get_neon_health_status():
    """Verifie l'etat reel de la connexion PostgreSQL Neon pour /health."""
    dsn = _get_database_url()
    if not dsn:
        return False, "DATABASE_URL non defini"
    if psycopg2 is None:
        return False, "Driver psycopg2 indisponible"
    with neon_lock:
        conn = _get_neon_connection()
        if conn is None:
            return False, _neon_last_error or "Connexion PostgreSQL impossible"
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
            conn.commit()
            return True, None
        except Exception as err:
            try:
                conn.rollback()
            except Exception:
                pass
            _close_neon_connection()
            _log_neon_error_throttled(f"Verification /health PostgreSQL echouee : {err}")
            conn2 = _get_neon_connection()
            if conn2 is not None:
                return True, None
            return False, _neon_last_error or str(err)

def _build_context_payload(norm_mode):
    """Construit le dictionnaire complet d'etat a persister pour 'prod' ou 'sim' (sous storage_lock)."""
    if norm_mode == "prod":
        prod_pending = {
            k: v for k, v in state.get("pending_configs", {}).items()
            if v.get("mode", "prod") == "prod"
        }
        return {
            "settings": state["settings"],
            "users": state["users"],
            "vehicles": state["vehicles"],
            "live": state["live"],
            "tracks": state["tracks"],
            "infractions": state["infractions"],
            "host_location": host_location,
            "pending_configs": prod_pending,
            "reset_requests": state["reset_requests"],
            "saved_at": datetime.now().astimezone().isoformat(),
        }
    sim_pending = {
        k: v for k, v in state.get("pending_configs", {}).items()
        if v.get("mode") == "sim"
    }
    with sim_frames_lock:
        frames_snap = list(sim_raw_frames[-SIM_RAW_FRAMES_MAX:])
    return {
        "sim_settings": state["sim_settings"],
        "sim_vehicles": state["sim_vehicles"],
        "sim_live": state["sim_live"],
        "sim_tracks": state["sim_tracks"],
        "sim_infractions": state["sim_infractions"],
        "sim_host_location": sim_host_location,
        "active_vehicle_id": active_vehicle_id,
        "active_sim_config": state.get("active_sim_config"),
        "sim_raw_frames": frames_snap,
        "pending_configs": sim_pending,
        "saved_at": datetime.now().astimezone().isoformat(),
    }

def _write_local_fleet_data_unlocked():
    """Ecrit fleet_data.json localement (sous storage_lock)."""
    try:
        data = {
            "settings": state["settings"],
            "sim_settings": state["sim_settings"],
            "users": state["users"],
            "vehicles": state["vehicles"],
            "sim_vehicles": state["sim_vehicles"],
            "reset_requests": state["reset_requests"],
        }
        _atomic_write_json(DATA_FILE, data)
    except Exception as e:
        print(f"[BDD] Erreur ecriture {DATA_FILE} : {e}")

def _write_local_context_unlocked(norm_mode, payload):
    """Ecrit prod_storage.json ou sim_storage.json localement (sous storage_lock)."""
    prod_path, sim_path = _storage_paths()
    target_path = prod_path if norm_mode == "prod" else sim_path
    _atomic_write_json(target_path, payload)

def _apply_context_payload_unlocked(norm_mode, pdata):
    """Applique un payload ('prod' ou 'sim') en memoire puis met a jour le cache JSON local (sous storage_lock)."""
    global active_vehicle_id
    if not isinstance(pdata, dict):
        return
    if norm_mode == "prod":
        if isinstance(pdata.get("settings"), dict):
            state["settings"].update(pdata["settings"])
        if isinstance(pdata.get("users"), dict) and pdata["users"]:
            state["users"] = pdata["users"]
        if isinstance(pdata.get("vehicles"), dict):
            state["vehicles"] = pdata["vehicles"]
        if isinstance(pdata.get("live"), dict):
            state["live"] = pdata["live"]
        if isinstance(pdata.get("tracks"), dict):
            state["tracks"] = pdata["tracks"]
        if isinstance(pdata.get("infractions"), list):
            state["infractions"] = pdata["infractions"]
        if isinstance(pdata.get("host_location"), dict):
            host_location.update(pdata["host_location"])
        if isinstance(pdata.get("reset_requests"), dict):
            state["reset_requests"] = pdata["reset_requests"]
        if isinstance(pdata.get("pending_configs"), dict):
            for pk in [k for k, v in state["pending_configs"].items() if v.get("mode", "prod") == "prod"]:
                state["pending_configs"].pop(pk, None)
            state["pending_configs"].update(pdata["pending_configs"])
        default_lim = state["settings"].get("limite_vitesse_kmh", 50.0)
        for v in state["vehicles"].values():
            enrich_vehicle_physics(v, default_lim)
        _apply_mqtt_settings(reconnect=True)
        _write_local_context_unlocked("prod", pdata)
        _write_local_fleet_data_unlocked()
    else:
        if isinstance(pdata.get("sim_settings"), dict):
            state["sim_settings"].update(pdata["sim_settings"])
        if isinstance(pdata.get("sim_vehicles"), dict):
            state["sim_vehicles"] = pdata["sim_vehicles"]
        if isinstance(pdata.get("sim_live"), dict):
            state["sim_live"] = pdata["sim_live"]
        if isinstance(pdata.get("sim_tracks"), dict):
            state["sim_tracks"] = pdata["sim_tracks"]
        if isinstance(pdata.get("sim_infractions"), list):
            state["sim_infractions"] = pdata["sim_infractions"]
        if isinstance(pdata.get("sim_host_location"), dict):
            sim_host_location.update(pdata["sim_host_location"])
        if pdata.get("active_vehicle_id"):
            active_vehicle_id = pdata["active_vehicle_id"]
        if isinstance(pdata.get("active_sim_config"), dict):
            state["active_sim_config"] = pdata["active_sim_config"]
        if isinstance(pdata.get("sim_raw_frames"), list):
            with sim_frames_lock:
                sim_raw_frames[:] = pdata["sim_raw_frames"][-SIM_RAW_FRAMES_MAX:]
        if isinstance(pdata.get("pending_configs"), dict):
            for pk in [k for k, v in state["pending_configs"].items() if v.get("mode") == "sim"]:
                state["pending_configs"].pop(pk, None)
            state["pending_configs"].update(pdata["pending_configs"])
        sim_lim = state["sim_settings"].get("limite_vitesse_kmh", 50.0)
        for v in state["sim_vehicles"].values():
            enrich_vehicle_physics(v, sim_lim)
        _write_local_context_unlocked("sim", pdata)
        _write_local_fleet_data_unlocked()

def _neon_upsert_state(norm_mode, payload):
    """Execute un UPSERT atomique dans PostgreSQL Neon pour store_key ('prod' ou 'sim')."""
    if not _neon_is_enabled():
        return False
    json_str = json.dumps(payload, ensure_ascii=False)
    for attempt in range(2):
        with neon_lock:
            conn = _get_neon_connection()
            if conn is None:
                return False
            try:
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        INSERT INTO obu_state (store_key, payload, updated_at)
                        VALUES (%s, %s::jsonb, NOW())
                        ON CONFLICT (store_key) DO UPDATE
                          SET payload = EXCLUDED.payload,
                              updated_at = NOW()
                        RETURNING updated_at
                        """,
                        (norm_mode, json_str),
                    )
                    row = cur.fetchone()
                conn.commit()
                if row and row[0] is not None:
                    _neon_last_updated[norm_mode] = row[0]
                return True
            except Exception as err:
                try:
                    conn.rollback()
                except Exception:
                    pass
                _close_neon_connection()
                if attempt == 0:
                    continue
                _log_neon_error_throttled(f"Echec UPSERT '{norm_mode}' (sauvegarde locale conservee) : {err}")
                return False
    return False

def _neon_bootstrap_sync():
    """Au demarrage, charge prod/sim depuis Neon si presents, sinon initialise Neon avec l'etat local."""
    if not _get_database_url():
        print("[NEON] DATABASE_URL non defini (mode JSON local uniquement).")
        return False
    if psycopg2 is None:
        print("[NEON] Driver psycopg2 absent (mode JSON local uniquement).")
        return False
    with neon_lock:
        conn = _get_neon_connection()
        if conn is None:
            return False
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT store_key, payload, updated_at FROM obu_state WHERE store_key IN ('prod', 'sim')")
                rows = {r[0]: (r[1], r[2]) for r in cur.fetchall()}
            conn.commit()
        except Exception as err:
            try:
                conn.rollback()
            except Exception:
                pass
            _close_neon_connection()
            _log_neon_error_throttled(f"Lecture initiale impossible : {err}")
            return False

    for store_key in ("prod", "sim"):
        if store_key in rows:
            pdata, upd_at = rows[store_key]
            if isinstance(pdata, str):
                pdata = json.loads(pdata)
            needs_user_backfill = (store_key == "prod" and not (isinstance(pdata, dict) and pdata.get("users")))
            with storage_lock:
                _apply_context_payload_unlocked(store_key, pdata)
                if needs_user_backfill:
                    merged_payload = _build_context_payload("prod")
            _neon_last_updated[store_key] = upd_at
            if needs_user_backfill:
                _neon_upsert_state("prod", merged_payload)
        else:
            with storage_lock:
                seed_payload = _build_context_payload(store_key)
            _neon_upsert_state(store_key, seed_payload)
    print("[NEON] Synchronisation initiale PostgreSQL Neon terminee.")
    return True

def sync_from_neon_if_newer(min_interval_s=0.0):
    """Recharge depuis Neon les contextes ('prod'/'sim') dont updated_at est plus recent en base."""
    global _neon_last_sync_check_mono
    if not _neon_is_enabled():
        return False
    now_m = time.monotonic()
    if min_interval_s > 0.0 and (now_m - _neon_last_sync_check_mono) < min_interval_s:
        return False

    for attempt in range(2):
        with neon_lock:
            now_m = time.monotonic()
            if min_interval_s > 0.0 and (now_m - _neon_last_sync_check_mono) < min_interval_s:
                return False
            conn = _get_neon_connection()
            if conn is None:
                return False
            try:
                _neon_last_sync_check_mono = now_m
                with conn.cursor() as cur:
                    cur.execute("SELECT store_key, updated_at FROM obu_state WHERE store_key IN ('prod', 'sim')")
                    timestamps = {r[0]: r[1] for r in cur.fetchall()}
                stale_keys = [
                    k for k, db_ts in timestamps.items()
                    if db_ts is not None and (_neon_last_updated.get(k) is None or db_ts > _neon_last_updated[k])
                ]
                if not stale_keys:
                    conn.commit()
                    return False
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT store_key, payload, updated_at FROM obu_state WHERE store_key = ANY(%s)",
                        (stale_keys,),
                    )
                    fetched = cur.fetchall()
                conn.commit()
                for store_key, pdata, upd_at in fetched:
                    if isinstance(pdata, str):
                        pdata = json.loads(pdata)
                    with storage_lock:
                        _apply_context_payload_unlocked(store_key, pdata)
                    _neon_last_updated[store_key] = upd_at
                return bool(fetched)
            except Exception as err:
                try:
                    conn.rollback()
                except Exception:
                    pass
                _close_neon_connection()
                if attempt == 0:
                    continue
                _log_neon_error_throttled(f"Sync lecture ignoree (mode local actif) : {err}")
                return False
    return False

def neon_sync_worker():
    """Synchronisation legere en arriere-plan toutes les 5 secondes avec PostgreSQL Neon."""
    while not _stop_event.is_set():
        if _stop_event.wait(5.0):
            break
        if not _neon_is_enabled():
            continue
        try:
            sync_from_neon_if_newer(min_interval_s=0.0)
        except Exception as err:
            _log_neon_error_throttled(f"Erreur boucle sync Neon : {err}")

def save_context_storage(ctx_mode="prod"):
    """Persiste durablement sur disque un contexte complet puis execute un UPSERT dans PostgreSQL Neon."""
    _, _, _, _, _, norm_mode = _ctx_keys(ctx_mode)
    payload = None
    with storage_lock:
        try:
            payload = _build_context_payload(norm_mode)
            _write_local_context_unlocked(norm_mode, payload)
        except Exception as e:
            print(f"[PERSISTANCE {norm_mode.upper()}] Erreur ecriture disque : {e}")
    if payload is not None:
        _neon_upsert_state(norm_mode, payload)

def load_data():
    """Charge la configuration generale et recharge les donnees durables Prod & Sim (local + Neon)."""
    global active_vehicle_id
    prod_path, sim_path = _storage_paths()
    initial_data_file = DATA_FILE if os.path.exists(DATA_FILE) else BUNDLED_DATA_FILE
    with storage_lock:
        if initial_data_file and os.path.exists(initial_data_file):
            try:
                with open(initial_data_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if "settings" in data:
                        state["settings"].update(data["settings"])
                    if "sim_settings" in data:
                        state["sim_settings"].update(data["sim_settings"])
                    if "users" in data:
                        state["users"] = data["users"]
                    if not os.path.exists(prod_path) and isinstance(data.get("vehicles"), dict):
                        state["vehicles"] = data["vehicles"]
                    if not os.path.exists(sim_path) and isinstance(data.get("sim_vehicles"), dict):
                        state["sim_vehicles"] = data["sim_vehicles"]
                    if "reset_requests" in data and isinstance(data["reset_requests"], dict):
                        state["reset_requests"] = data["reset_requests"]
            except Exception as e:
                print(f"[BDD] Erreur lecture {initial_data_file} : {e}")

        if os.path.exists(prod_path):
            try:
                with open(prod_path, "r", encoding="utf-8") as f:
                    pdata = json.load(f)
                if isinstance(pdata.get("settings"), dict):
                    state["settings"].update(pdata["settings"])
                if isinstance(pdata.get("users"), dict) and pdata["users"]:
                    state["users"] = pdata["users"]
                if isinstance(pdata.get("vehicles"), dict):
                    state["vehicles"] = pdata["vehicles"]
                if isinstance(pdata.get("live"), dict):
                    state["live"] = pdata["live"]
                if isinstance(pdata.get("tracks"), dict):
                    state["tracks"] = pdata["tracks"]
                if isinstance(pdata.get("infractions"), list):
                    state["infractions"] = pdata["infractions"]
                if isinstance(pdata.get("host_location"), dict):
                    host_location.update(pdata["host_location"])
                if isinstance(pdata.get("reset_requests"), dict):
                    state["reset_requests"] = pdata["reset_requests"]
                if isinstance(pdata.get("pending_configs"), dict):
                    state["pending_configs"].update(pdata["pending_configs"])
            except Exception as e:
                print(f"[PERSISTANCE PROD] Erreur lecture {prod_path} : {e}")

        if os.path.exists(sim_path):
            try:
                with open(sim_path, "r", encoding="utf-8") as f:
                    sdata = json.load(f)
                if isinstance(sdata.get("sim_settings"), dict):
                    state["sim_settings"].update(sdata["sim_settings"])
                if isinstance(sdata.get("sim_vehicles"), dict):
                    state["sim_vehicles"] = sdata["sim_vehicles"]
                if isinstance(sdata.get("sim_live"), dict):
                    state["sim_live"] = sdata["sim_live"]
                if isinstance(sdata.get("sim_tracks"), dict):
                    state["sim_tracks"] = sdata["sim_tracks"]
                if isinstance(sdata.get("sim_infractions"), list):
                    state["sim_infractions"] = sdata["sim_infractions"]
                if isinstance(sdata.get("sim_host_location"), dict):
                    sim_host_location.update(sdata["sim_host_location"])
                if sdata.get("active_vehicle_id"):
                    active_vehicle_id = sdata["active_vehicle_id"]
                if isinstance(sdata.get("active_sim_config"), dict):
                    state["active_sim_config"] = sdata["active_sim_config"]
                if isinstance(sdata.get("sim_raw_frames"), list):
                    with sim_frames_lock:
                        sim_raw_frames[:] = sdata["sim_raw_frames"][-SIM_RAW_FRAMES_MAX:]
                if isinstance(sdata.get("pending_configs"), dict):
                    state["pending_configs"].update(sdata["pending_configs"])
            except Exception as e:
                print(f"[PERSISTANCE SIM] Erreur lecture {sim_path} : {e}")

    default_lim = state["settings"].get("limite_vitesse_kmh", 50.0)
    for v in state["vehicles"].values():
        enrich_vehicle_physics(v, default_lim)
    sim_lim = state["sim_settings"].get("limite_vitesse_kmh", 50.0)
    for v in state["sim_vehicles"].values():
        enrich_vehicle_physics(v, sim_lim)
    _apply_mqtt_settings(reconnect=False)
    _neon_bootstrap_sync()

def save_data(ctx_mode=None):
    """Sauvegarde les donnees globales (fleet_data.json) et les stockages durables Prod & Sim (local + Neon)."""
    with storage_lock:
        _write_local_fleet_data_unlocked()
    if ctx_mode is None:
        save_context_storage("prod")
        save_context_storage("sim")
    else:
        save_context_storage(ctx_mode)

def generate_api_key():
    return "vg_" + secrets.token_hex(16)

def haversine_km(lat1, lon1, lat2, lon2):
    """Calcule la distance orthodromique en kilometres entre deux coordonnees GPS."""
    r = 6371.0
    p1 = math.radians(float(lat1))
    p2 = math.radians(float(lat2))
    dp = math.radians(float(lat2) - float(lat1))
    dl = math.radians(float(lon2) - float(lon1))
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * (math.sin(dl / 2.0) ** 2)
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))

def _parse_ts_dt(raw_ts, fallback_dt=None):
    if not raw_ts:
        return fallback_dt
    try:
        dt = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
        if dt.tzinfo is None and fallback_dt is not None:
            dt = dt.replace(tzinfo=fallback_dt.tzinfo)
        return dt
    except Exception:
        return fallback_dt

def resolve_telemetry_mode(body, device_id, source="http", topic=None):
    """Determine strictement si une trame appartient au contexte Production ('prod') ou Banc de Test ('sim')."""
    if topic and "/sim/" in topic.lower():
        return "sim"
    explicit = str(body.get("mode") or "").strip().lower()
    if explicit in ("sim", "simulation", "test", "wokwi"):
        return "sim"
    if bool(body.get("simulation")):
        return "sim"
    if source == "serial":
        return "sim"
    src_tag = str(body.get("source") or "").strip().lower()
    if "wokwi" in src_tag or "sim" in src_tag or "wokwi" in str(device_id or "").lower():
        return "sim"
    if explicit in ("prod", "production", "real"):
        return "prod"

    clean_dev = str(device_id or "").strip().lower()
    in_prod = any(
        clean_dev in (
            str(v.get("imei") or "").strip().lower(),
            str(v.get("id_boitier") or "").strip().lower(),
            str(v.get("id_vehicule") or "").strip().lower(),
            str(v.get("cle_api") or "").strip().lower(),
        )
        for v in state["vehicles"].values()
    )
    in_sim = any(
        clean_dev in (
            str(v.get("imei") or "").strip().lower(),
            str(v.get("id_boitier") or "").strip().lower(),
            str(v.get("id_vehicule") or "").strip().lower(),
            str(v.get("cle_api") or "").strip().lower(),
        )
        for v in state["sim_vehicles"].values()
    )
    if in_sim and not in_prod:
        return "sim"
    return "prod"

def _is_vehicle_online(veh, ctx_mode="prod"):
    """Indique si le boitier a emis recemment dans son contexte."""
    _, live_k, _, _, settings_k, _ = _ctx_keys(ctx_mode)
    vid = veh.get("id_vehicule") or veh.get("device_id")
    lv = state[live_k].get(vid)
    if not lv:
        return False
    raw_seen = str(lv.get("timestamp_reception") or lv.get("derniere_maj") or "").strip()
    if not raw_seen:
        return True
    offline_after_s = float(state[settings_k].get("hors_ligne_apres_s", 35))
    try:
        now_dt = datetime.now().astimezone()
        seen_dt = datetime.fromisoformat(raw_seen.replace("Z", "+00:00"))
        if seen_dt.tzinfo is None:
            seen_dt = seen_dt.replace(tzinfo=now_dt.tzinfo)
        return (now_dt - seen_dt).total_seconds() <= offline_after_s
    except Exception:
        return True

def build_obu_config_payload(veh, settings_dict=None):
    """Construit la trame JSON de configuration physique & securite a envoyer au boitier OBU."""
    s = settings_dict or state["settings"]
    enrich_vehicle_physics(veh, s.get("limite_vitesse_kmh", 50.0))
    id_boitier = str(veh.get("id_boitier") or veh.get("imei") or veh.get("id_vehicule") or "").strip()
    return {
        "id_boitier": id_boitier,
        "numero_sim": str(veh.get("numero_sim") or "").strip(),
        "diametre_mm": veh["diametre_pneu_mm"],
        "diametre_pneu_mm": veh["diametre_pneu_mm"],
        "diametre_m": veh["diametre_m"],
        "nb_aimants": veh["nb_aimants"],
        "circonference_m": veh["circonference_m"],
        "resolution_spatiale_m": veh["resolution_spatiale_m"],
        "facteur_kmh": veh["facteur_kmh"],
        "vitesse_prealerte": veh["vitesse_prealerte_kmh"],
        "vitesse_max": veh["vitesse_max_kmh"],
        "frequence_envoi_s": int(s.get("frequence_envoi_s", 30)),
        "intervalle_sd_s": int(s.get("intervalle_sd_s", 5)),
        "delai_arret_s": int(s.get("delai_arret_s", 60)),
        "seuil_ecart_hall_gps_pct": float(s.get("seuil_ecart_hall_gps_pct", 20.0)),
        "cadence_envoi_s": int(s.get("frequence_envoi_s", s.get("actualisation_s", 30))),
        "tolerance_hall_gps_kmh": float(s.get("tolerance_kmh", 0)),
        "hors_ligne_apres_s": int(s.get("hors_ligne_apres_s", 35)),
        "vitesse_reference": str(s.get("vitesse_reference") or "can"),
        "config_version": int(time.time())
    }

def publish_active_sim_config(veh=None):
    """Publie la configuration active de simulation avec retain=True sur bajaj/sim/active_config."""
    if veh is None:
        if state.get("active_sim_config"):
            payload = state["active_sim_config"]
        elif state["sim_vehicles"]:
            pref = state["sim_vehicles"].get(active_vehicle_id) or next(iter(state["sim_vehicles"].values()))
            payload = build_obu_config_payload(pref, state["sim_settings"])
        else:
            return None
    else:
        payload = build_obu_config_payload(veh, state["sim_settings"])
    state["active_sim_config"] = payload
    topic_active = f"{MQTT_TOPIC_PREFIX}/sim/active_config"
    sent = publish_mqtt_command(topic_active, payload, retain=True)
    print(f"[SIM ACTIVE CONFIG -> MQTT] {payload.get('id_boitier')} sur {topic_active} (retain=True, MQTT={sent})")
    return {"topic": topic_active, "sent_mqtt": sent, "payload": payload}

def publish_obu_config(veh, settings_dict=None, ctx_mode="prod"):
    """Publie la configuration sur bajaj/<id_boitier>/config (retain=True) et met en file d'attente si hors ligne."""
    _, _, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)
    s = settings_dict or state[settings_k]
    payload = build_obu_config_payload(veh, s)
    dev_key = payload["id_boitier"] or veh.get("id_vehicule")
    topic = (
        f"{MQTT_TOPIC_PREFIX}/sim/{dev_key}/config"
        if norm_mode == "sim"
        else f"{MQTT_TOPIC_PREFIX}/{dev_key}/config"
    )
    sent_mqtt = publish_mqtt_command(topic, payload, retain=True)
    if norm_mode == "sim":
        state["active_sim_config"] = payload
        publish_mqtt_command(f"{MQTT_TOPIC_PREFIX}/sim/active_config", payload, retain=True)
        print(f"[SIM ACTIVE CONFIG -> MQTT] {dev_key} sur {MQTT_TOPIC_PREFIX}/sim/active_config (retain=True, MQTT={sent_mqtt})")
    online = _is_vehicle_online(veh, norm_mode)
    now_str = datetime.now().astimezone().isoformat()
    if sent_mqtt and online:
        veh["config_sync_status"] = "synced"
        veh["last_config_sync_at"] = now_str
        state["pending_configs"].pop(dev_key, None)
    else:
        veh["config_sync_status"] = "pending"
        state["pending_configs"][dev_key] = {
            "topic": topic,
            "payload": payload,
            "mode": norm_mode,
            "queued_at": now_str
        }
    veh["last_config_payload"] = payload
    print(f"[CONFIG OBU -> MQTT] {dev_key} ({norm_mode}) sur {topic} | MQTT={sent_mqtt} | Statut={veh['config_sync_status']}")
    return {"topic": topic, "sent_mqtt": sent_mqtt, "status": veh["config_sync_status"], "payload": payload}

def flush_pending_config_on_contact(veh, dev_ids, ctx_mode="prod", is_ack=False):
    """Quand un boitier se manifeste, transmet toute configuration en attente et marque Synchronise."""
    now_str = datetime.now().astimezone().isoformat()
    matched_key = None
    for candidate in dev_ids:
        if candidate and candidate in state["pending_configs"]:
            matched_key = candidate
            break
    if matched_key:
        entry = state["pending_configs"][matched_key]
        topic = entry.get("topic") or f"{MQTT_TOPIC_PREFIX}/{matched_key}/config"
        payload = entry.get("payload") or build_obu_config_payload(veh)
        sent = publish_mqtt_command(topic, payload, retain=True)
        if sent or is_ack:
            veh["config_sync_status"] = "synced"
            veh["last_config_sync_at"] = now_str
            state["pending_configs"].pop(matched_key, None)
            save_data(ctx_mode)
            print(f"[CONFIG OBU SYNC] Configuration en attente transmise a {matched_key} sur {topic}")
    elif is_ack:
        veh["config_sync_status"] = "synced"
        veh["last_config_sync_at"] = now_str
        save_data(ctx_mode)

def process_telemetry_payload(body, source="http", topic=None):
    """Traite et enregistre un point de telemetrie avec cloisonnement strict Prod ('prod') vs Banc de Test ('sim')."""
    now_local = datetime.now().astimezone()
    now_str = now_local.isoformat()
    now_ms = int(time.time() * 1000)
    global last_telemetry_at
    last_telemetry_at = now_str

    device_id = str(
        body.get("id_boitier")
        or body.get("imei")
        or body.get("id_vehicule")
        or body.get("device_id")
        or ""
    ).strip()
    if not device_id:
        return

    ctx_mode = resolve_telemetry_mode(body, device_id, source=source, topic=topic)
    veh_k, live_k, tracks_k, inf_k, settings_k, ctx_mode = _ctx_keys(ctx_mode)
    loc_src = sim_host_location if ctx_mode == "sim" else host_location

    if ctx_mode == "sim":
        kind = "history" if (topic and topic.endswith("/history")) or body.get("differe") else "telemetry"
        if body.get("status"):
            kind = str(body.get("status"))
        with sim_frames_lock:
            sim_raw_frames.append({
                "received_at": now_str,
                "source": source,
                "topic": topic or f"{MQTT_TOPIC_PREFIX}/sim/{device_id}/{kind}",
                "kind": kind,
                "device_id": device_id,
                "payload": body
            })
            if len(sim_raw_frames) > SIM_RAW_FRAMES_MAX:
                del sim_raw_frames[:-SIM_RAW_FRAMES_MAX]

    # Gestion des accuses MQTT (Reset Mission ou Config Sync ACK)
    if body.get("status") == "MISSION_RESET_OK":
        for v in state[veh_k].values():
            if device_id.lower() in (
                str(v.get("imei", "")).lower(),
                str(v.get("id_boitier", "")).lower(),
                str(v.get("id_vehicule", "")).lower(),
            ):
                vid = v["id_vehicule"]
                if vid in state[live_k]:
                    state[live_k][vid]["distance_km"] = 0.0
                    state[live_k][vid]["cumul_km"] = 0.0
                save_context_storage(ctx_mode)
                print(f" [ADMIN {ctx_mode.upper()}] Confirmation MQTT MISSION_RESET_OK recue pour {vid}")
                break
        return

    is_cfg_ack = (body.get("status") == "CONFIG_ACK" or bool(body.get("config_ack")))
    if is_cfg_ack:
        for v in state[veh_k].values():
            if device_id.lower() in (
                str(v.get("imei", "")).lower(),
                str(v.get("id_boitier", "")).lower(),
                str(v.get("id_vehicule", "")).lower(),
            ):
                flush_pending_config_on_contact(
                    v,
                    [device_id, v.get("id_boitier"), v.get("imei"), v.get("id_vehicule")],
                    ctx_mode=ctx_mode,
                    is_ack=True
                )
                save_context_storage(ctx_mode)
                break
        return

    try:
        raw_lat = body.get("latitude", body.get("lat"))
        raw_lng = body.get("longitude", body.get("lng", body.get("lon")))
        has_hw_gps = (raw_lat is not None and raw_lng is not None)
        if has_hw_gps:
            lat = float(raw_lat)
            lng = float(raw_lng)
            if not (math.isfinite(lat) and math.isfinite(lng) and -90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0):
                has_hw_gps = False
                lat = None
                lng = None
        if not has_hw_gps:
            lat = loc_src["latitude"]
            lng = loc_src["longitude"]
            if ctx_mode == "sim" and (lat is None or lng is None):
                lat = host_location["latitude"]
                lng = host_location["longitude"]
            gps_source = "browser" if (lat is not None and lng is not None) else "none"
        else:
            gps_source = "hardware"

        v_can = float(body.get("vitesse_roue", body.get("vitesse_can", body.get("speed_kmh", 0.0))))
        raw_gnss = body.get("vitesse_gnss", body.get("gnss_kmh"))
        v_gnss = float(raw_gnss) if raw_gnss is not None else (v_can if has_hw_gps else None)
        cap = float(body.get("cap", 0.0))
        dist_km = float(body.get("distance_km", body.get("cumul_km", body.get("distance_mission", 0.0))))
        freq_hz = float(body.get("frequence_hz", 0.0))
        vmax_jour = body.get("vmax_jour_kmh")
        vmax_jour = float(vmax_jour) if vmax_jour is not None else None
        raw_etat = str(body.get("etat_vitesse") or "").strip().upper()
        pre_alerte_flag = bool(body.get("pre_alerte", False))
        overspeed_alarm = bool(body.get("overspeed_alarm", False))
    except (TypeError, ValueError):
        return

    differe = bool(body.get("differe", False))

    # Deduplication courte uniquement sur les trames directes (jamais sur le rattrapage /history)
    if not differe:
        raw_ts_key = str(body.get("timestamp_capture") or body.get("timestamp") or "")
        sig_key = (ctx_mode, device_id.lower(), raw_ts_key, round(v_can, 1), round(dist_km, 3), overspeed_alarm, pre_alerte_flag)
        now_mono = time.monotonic()
        with telemetry_dedup_lock:
            expired = [k for k, ts_val in recent_telemetry_sigs.items() if now_mono - ts_val > 1.5]
            for k in expired:
                recent_telemetry_sigs.pop(k, None)
            if sig_key in recent_telemetry_sigs:
                return
            recent_telemetry_sigs[sig_key] = now_mono

    # Seuil d'immobilité : sous 1 km/h, filtre anti-bruit pour supprimer tout sautillement / dérive
    if v_can < 1.0 and (v_gnss is None or v_gnss < 1.0):
        v_can = 0.0
        if v_gnss is not None:
            v_gnss = 0.0
        freq_hz = 0.0

    def clean_id(s):
        return str(s or "").strip().lower()

    # Recherche du véhicule appairé dans le contexte cible (prod ou sim uniquement)
    clean_dev = clean_id(device_id)
    matched_veh = None
    for v in state[veh_k].values():
        v_imei = clean_id(v.get("imei"))
        v_boitier = clean_id(v.get("id_boitier"))
        v_id = clean_id(v.get("id_vehicule"))
        v_key = clean_id(v.get("cle_api"))
        if clean_dev in (v_imei, v_boitier, v_id, v_key):
            matched_veh = v
            break

    # Auto-découverte dans le contexte approprié uniquement
    if not matched_veh:
        default_limit = float(state[settings_k].get("limite_vitesse_kmh", 50.0))
        new_veh = enrich_vehicle_physics({
            "id_vehicule": device_id,
            "device_id": device_id,
            "nom": f"Test {device_id}" if ctx_mode == "sim" else f"Véhicule {device_id}",
            "plaque": "",
            "plate": "",
            "conducteur": "Simulation Wokwi" if ctx_mode == "sim" else "Auto-découvert MQTT",
            "driver": "Simulation Wokwi" if ctx_mode == "sim" else "Auto-découvert MQTT",
            "vitesse_max_kmh": default_limit,
            "speed_limit": default_limit,
            "status": "online",
            "imei": device_id,
            "id_boitier": device_id,
            "numero_sim": "",
            "diametre_pneu_mm": 410.0,
            "nb_aimants": 4,
            "config_sync_status": "synced",
            "latitude": lat,
            "longitude": lng,
            "cle_api": generate_api_key()
        }, default_limit)
        state[veh_k][device_id] = new_veh
        if ctx_mode == "prod":
            state["unpaired_devices"].pop(device_id, None)
        save_data(ctx_mode)
        matched_veh = new_veh
        print(f"[AUTO-DECOUVERTE {ctx_mode.upper()}] Nouveau boitier '{device_id}' enregistre automatiquement.")

    vid = matched_veh["id_vehicule"]
    if ctx_mode == "prod":
        state["unpaired_devices"].pop(device_id, None)

    # Synchronise une configuration en attente dès que le boîtier reprend contact
    flush_pending_config_on_contact(
        matched_veh,
        [device_id, matched_veh.get("id_boitier"), matched_veh.get("imei"), vid],
        ctx_mode=ctx_mode,
        is_ack=False
    )

    raw_ts_str = str(body.get("timestamp_capture") or body.get("timestamp") or "").strip()
    if not differe or not raw_ts_str or raw_ts_str.startswith("2026-01-01"):
        ts_capture = now_str
    else:
        local_offset = now_local.strftime("%z") or "+0300"
        if len(local_offset) == 5:
            local_offset = f"{local_offset[:3]}:{local_offset[3:]}"
        if raw_ts_str.endswith("Z"):
            ts_capture = raw_ts_str[:-1] + local_offset
        elif "+" not in raw_ts_str[10:] and "-" not in raw_ts_str[10:]:
            ts_capture = raw_ts_str + local_offset
        else:
            ts_capture = raw_ts_str

    veh_info = matched_veh
    raw_odo = body.get("odometre_total", body.get("odo_km", body.get("odometer_km")))
    if raw_odo is not None:
        odo_total = float(raw_odo)
    else:
        prev_live = state[live_k].get(vid) or {}
        prev_odo = float(prev_live.get("odometre_total") or 0.0)
        prev_dist = float(prev_live.get("cumul_km") or 0.0)
        delta_km = (dist_km - prev_dist) if dist_km >= prev_dist else dist_km
        odo_total = round(prev_odo + max(0.0, delta_km), 3)

    v_max = veh_info.get("vitesse_max_kmh")
    if v_max is None:
        v_max = state[settings_k].get("limite_vitesse_kmh", 50)

    v_limite = float(v_max)
    v_ref = v_can if (state[settings_k].get("vitesse_reference") == "can" or v_gnss is None) else v_gnss
    tolerance = float(state[settings_k].get("tolerance_kmh", 0))
    pre_seuil = max(0.0, v_limite - 5.0)

    if raw_etat in ("NORMAL", "PRE_ALERTE", "SURVITESSE"):
        etat_vitesse = raw_etat
    elif overspeed_alarm or v_ref > (v_limite + tolerance):
        etat_vitesse = "SURVITESSE"
    elif pre_alerte_flag or v_ref > pre_seuil:
        etat_vitesse = "PRE_ALERTE"
    else:
        etat_vitesse = "NORMAL"

    pre_alerte = (etat_vitesse == "PRE_ALERTE")
    if etat_vitesse == "SURVITESSE":
        overspeed_alarm = True

    seuil_ecart_pct = float(state[settings_k].get("seuil_ecart_hall_gps_pct", 20.0))
    anomalie_capteur = False
    if v_gnss is not None and max(v_can, v_gnss) >= 10.0:
        ecart_pct = abs(v_can - v_gnss) / max(v_can, v_gnss) * 100.0
        if ecart_pct > seuil_ecart_pct or (v_gnss >= 10.0 and v_can <= 0.5) or (v_can >= 10.0 and v_gnss <= 0.5):
            anomalie_capteur = True

    live_payload = {
        "id_vehicule": vid,
        "nom": veh_info.get("nom", vid),
        "plaque": veh_info.get("plaque", ""),
        "vitesse_max_kmh": v_max,
        "vitesse_prealerte_kmh": pre_seuil,
        "imei": device_id,
        "id_boitier": veh_info.get("id_boitier", device_id),
        "mode": ctx_mode,
        "config_sync_status": veh_info.get("config_sync_status", "synced"),
        "latitude": lat,
        "longitude": lng,
        "gps_source": gps_source,
        "gps_hardware": has_hw_gps,
        "cap": cap,
        "vitesse_can": v_can,
        "vitesse_roue": v_can,
        "vitesse_gnss": v_gnss,
        "frequence_hz": freq_hz,
        "distance_km": dist_km,
        "cumul_km": dist_km,
        "vmax_jour_kmh": vmax_jour,
        "odometre_total": odo_total,
        "etat_vitesse": etat_vitesse,
        "pre_alerte": pre_alerte,
        "overspeed_alarm": overspeed_alarm,
        "anomalie_capteur": anomalie_capteur,
        "timestamp_reception": now_str,
        "timestamp_capture": ts_capture,
        "differe": differe
    }
    if not differe or vid not in state[live_k]:
        state[live_k][vid] = live_payload

    # Historique de trajectoire avec detection de saut GPS aberrant (> 5 km en < 60 s)
    if vid not in state[tracks_k]:
        state[tracks_k][vid] = []

    segment_reset = False
    if lat is not None and lng is not None and state[tracks_k][vid]:
        prev_with_coords = next(
            (pt for pt in reversed(state[tracks_k][vid]) if pt.get("latitude") is not None and pt.get("longitude") is not None),
            None
        )
        if prev_with_coords is not None:
            jump_km = haversine_km(prev_with_coords["latitude"], prev_with_coords["longitude"], lat, lng)
            prev_dt = _parse_ts_dt(prev_with_coords.get("timestamp_reception") or prev_with_coords.get("timestamp_capture"), now_local)
            cur_dt = _parse_ts_dt(now_str, now_local)
            dt_s = abs((cur_dt - prev_dt).total_seconds()) if (prev_dt and cur_dt) else 0.0
            if jump_km > 5.0 and dt_s < 60.0:
                print(f"[GPS RESET SEGMENT {ctx_mode.upper()}] {vid} : saut de {jump_km:.1f} km en {dt_s:.1f} s -> reinitialisation.")
                state[tracks_k][vid] = []
                segment_reset = True

    point = {
        "timestamp_capture": ts_capture,
        "timestamp_reception": now_str,
        "latitude": lat,
        "longitude": lng,
        "gps_source": gps_source,
        "gps_hardware": has_hw_gps,
        "cap": cap,
        "vitesse_can": v_can,
        "vitesse_roue": v_can,
        "vitesse_gnss": v_gnss,
        "frequence_hz": freq_hz,
        "distance_km": dist_km,
        "cumul_km": dist_km,
        "vmax_jour_kmh": vmax_jour,
        "odometre_total": odo_total,
        "etat_vitesse": etat_vitesse,
        "pre_alerte": pre_alerte,
        "overspeed_alarm": overspeed_alarm,
        "anomalie_capteur": anomalie_capteur,
        "differe": differe,
        "segment_reset": segment_reset,
        "mode": ctx_mode
    }
    state[tracks_k][vid].append(point)

    pos_str = f"({lat:.4f}, {lng:.4f})" if (lat is not None and lng is not None) else "(attente GPS/Geo)"
    tag_ctx = "SIM" if ctx_mode == "sim" else "PROD"

    if etat_vitesse == "SURVITESSE" or v_ref > (v_limite + tolerance) or overspeed_alarm:
        try:
            t_cap = datetime.fromisoformat(ts_capture.replace("Z", "+00:00")).timestamp() * 1000
            latence_ms = max(0, int(now_ms - t_cap))
        except Exception:
            latence_ms = 0

        infraction = {
            "id": len(state[inf_k]) + 1,
            "id_vehicule": vid,
            "timestamp_infraction": ts_capture,
            "timestamp_reception": now_str,
            "vitesse_can": v_can,
            "vitesse_gnss": v_gnss,
            "limite": v_limite,
            "latitude": lat,
            "longitude": lng,
            "gps_source": gps_source,
            "etat_vitesse": "SURVITESSE",
            "differe": differe,
            "latence_ms": latence_ms,
            "mode": ctx_mode
        }
        state[inf_k].append(infraction)
        mode_lbl = "DIFFERE (SD)" if differe else "DIRECT TEMPS REEL"
        print(f" [{tag_ctx} ALERTE ROUGE] {vid} : {v_ref:.1f} km/h (Limite: {v_limite}) | {mode_lbl} | Pos: {pos_str} | Latence: {latence_ms} ms")
    elif etat_vitesse == "PRE_ALERTE":
        mode_lbl = "DIFFERE (SD)" if differe else "DIRECT (4G)"
        print(f" [{tag_ctx} PRE-ALERTE ORANGE] {vid} : {v_ref:.1f} km/h (Seuil {pre_seuil:.1f}-{v_limite:.1f}) | {mode_lbl} | Pos: {pos_str}")
    else:
        mode_lbl = "DIFFERE (SD)" if differe else "DIRECT (4G)"
        print(f" [{tag_ctx} TELEMETRIE OK] {vid} : {v_ref:.1f} km/h | {mode_lbl} | Pos: {pos_str}")

    # Sauvegarde durable sur disque a chaque trame recue (prod_storage.json ou sim_storage.json)
    save_context_storage(ctx_mode)

def send_wokwi_command(command):
    """Envoie une ligne de commande au firmware ESP32 via la liaison serie TCP active."""
    with bridge_lock:
        sock = bridge_socket
        if not bridge_connected or sock is None:
            return False
        try:
            cmd_bytes = (command.strip() + "\n").encode("utf-8")
            if hasattr(sock, "write"):
                sock.write(cmd_bytes)
            elif hasattr(sock, "sendall"):
                sock.sendall(cmd_bytes)
            return True
        except Exception as e:
            print(f"[PONT WOKWI] Erreur d'ecriture commande : {e}")
            return False

def wokwi_serial_bridge_worker():
    """Connecte en continu le serveur Vigie au port serie RFC2217 ou TCP brut de Wokwi."""
    global bridge_socket, bridge_connected, bridge_connecting
    global bridge_last_error, bridge_last_attempt_at, bridge_last_error_log_at
    previous_error = None
    was_connected = False

    while not _stop_event.is_set():
        sock = None
        is_pyserial = False
        try:
            with bridge_lock:
                bridge_connecting = True
                bridge_last_attempt_at = datetime.now(timezone.utc).isoformat()

            # 1. Essai de connexion via PySerial RFC2217
            if serial is not None:
                try:
                    sock = serial.serial_for_url(
                        f"rfc2217://127.0.0.1:{WOKWI_PORT}",
                        baudrate=115200,
                        timeout=1
                    )
                    is_pyserial = True
                except Exception:
                    sock = None

            # 2. Si PySerial indisponible ou échoue, fallback sur une socket TCP directe
            if sock is None:
                raw_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                raw_sock.settimeout(2.0)
                raw_sock.connect(("127.0.0.1", WOKWI_PORT))
                raw_sock.settimeout(1.0)
                sock = raw_sock
                is_pyserial = False

            with bridge_lock:
                bridge_socket = sock
                bridge_connected = True
                bridge_connecting = False
                bridge_last_error = None

            if not was_connected:
                proto = "RFC2217" if is_pyserial else "TCP direct"
                print(f"\n[PONT WOKWI CONNECTE] Liaison etablie ({proto}) avec la simulation ESP32 sur 127.0.0.1:{WOKWI_PORT} !")
                # Synchronisation immediate de l'heure locale et de la position si deja connue
                time.sleep(0.3)
                send_wokwi_command(f"SET_TIME {int(time.time())}")
                if host_location["latitude"] is not None and host_location["longitude"] is not None:
                    send_wokwi_command(f"SET_POS {host_location['latitude']:.6f} {host_location['longitude']:.6f}")
            was_connected = True
            previous_error = None

            buf = ""
            empty_reads = 0
            while not _stop_event.is_set():
                # Détection de fermeture distante pour relancer la reconnexion proprement
                if is_pyserial:
                    if getattr(sock, "_thread", None) is not None and not sock._thread.is_alive():
                        raise RuntimeError("Thread RFC2217 terminé (simulateur redémarré)")
                    data = sock.read(sock.in_waiting or 1)
                else:
                    try:
                        data = sock.recv(1024)
                        if not data:
                            raise ConnectionResetError("Connexion TCP fermée par Wokwi")
                    except socket.timeout:
                        data = b""

                if not data:
                    empty_reads += 1
                    if is_pyserial and empty_reads > 5:
                        s_inner = getattr(sock, "_socket", None)
                        if s_inner is not None and s_inner.fileno() == -1:
                            raise ConnectionResetError("Socket RFC2217 fermée par l'hôte")
                    time.sleep(0.04)
                    continue

                empty_reads = 0
                buf += data.decode("utf-8", errors="ignore")
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    # Extraction robuste du JSON entre { et }
                    s_idx = line.find("{")
                    e_idx = line.rfind("}")
                    if s_idx != -1 and e_idx > s_idx:
                        json_str = line[s_idx:e_idx + 1]
                        try:
                            payload = json.loads(json_str)
                            if (
                                "id_boitier" in payload
                                or "imei" in payload
                                or "id_vehicule" in payload
                                or "vitesse_can" in payload
                                or "device_id" in payload
                                or "speed_kmh" in payload
                            ):
                                if "[STORE & FORWARD]" in line or "/history" in line:
                                    payload.setdefault("differe", True)
                                process_telemetry_payload(payload, source="serial")
                        except Exception:
                            pass
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            with bridge_lock:
                bridge_connected = False
                bridge_connecting = False
                bridge_last_error = error
            now = time.time()
            if error != previous_error or now - bridge_last_error_log_at >= 10:
                print(f"[PONT WOKWI] En attente du simulateur Wokwi (port {WOKWI_PORT})...")
                bridge_last_error_log_at = now
            previous_error = error
            was_connected = False
            _stop_event.wait(1)
        finally:
            with bridge_lock:
                if bridge_socket is sock:
                    bridge_socket = None
                bridge_connected = False
                bridge_connecting = False
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass

def _mqtt_encode_str(text):
    b = text.encode("utf-8")
    return struct.pack("!H", len(b)) + b

def _mqtt_encode_len(length):
    out = bytearray()
    while True:
        byte = length % 128
        length //= 128
        if length > 0:
            byte |= 0x80
        out.append(byte)
        if length == 0:
            break
    return bytes(out)

def _mqtt_recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionResetError("Connexion MQTT fermee")
        buf.extend(chunk)
    return bytes(buf)

def _mqtt_read_packet(sock):
    first = sock.recv(1)
    if not first:
        raise ConnectionResetError("Connexion MQTT fermee")
    header_byte = first[0]
    multiplier = 1
    rem_len = 0
    for _ in range(4):
        b = _mqtt_recv_exact(sock, 1)[0]
        rem_len += (b & 0x7F) * multiplier
        if (b & 0x80) == 0:
            break
        multiplier *= 128
    payload = _mqtt_recv_exact(sock, rem_len) if rem_len > 0 else b""
    return header_byte, payload

def publish_mqtt_command(topic, payload_dict, retain=False):
    """Publie un ordre JSON sur le broker MQTT (QoS 0, option retain=True pour config OBU)."""
    msg_bytes = json.dumps(payload_dict, ensure_ascii=False).encode("utf-8")
    var_payload = _mqtt_encode_str(topic) + msg_bytes
    hdr = b"\x31" if retain else b"\x30"
    pkt = hdr + _mqtt_encode_len(len(var_payload)) + var_payload
    with mqtt_lock:
        if not mqtt_connected or mqtt_socket is None:
            return False
        try:
            mqtt_socket.sendall(pkt)
            return True
        except Exception as exc:
            print(f"[MQTT TX] Erreur publication sur {topic} : {exc}")
            return False

def mqtt_bridge_worker():
    """Client MQTT 3.1.1 leger connecte au broker configure pour recevoir la telemetrie Prod et Simulation."""
    global mqtt_socket, mqtt_connected, mqtt_last_error, mqtt_last_message_at, mqtt_last_error_log_at
    pkt_id = 1

    while not _stop_event.is_set():
        sock = None
        active_broker = MQTT_BROKER
        active_port = MQTT_PORT
        active_tel_wild = MQTT_TOPIC_TELEMETRY_WILD
        active_hist_wild = MQTT_TOPIC_HISTORY_WILD
        active_sim_tel_wild = MQTT_TOPIC_SIM_TELEMETRY_WILD
        active_sim_hist_wild = MQTT_TOPIC_SIM_HISTORY_WILD
        try:
            sock = socket.create_connection((active_broker, active_port), timeout=10.0)
            sock.settimeout(2.0)

            client_id = f"vigie-srv-{secrets.token_hex(4)}"
            var_hdr = b"\x00\x04MQTT\x04\x02" + struct.pack("!H", 60)
            connect_payload = _mqtt_encode_str(client_id)
            connect_pkt = b"\x10" + _mqtt_encode_len(len(var_hdr) + len(connect_payload)) + var_hdr + connect_payload
            sock.sendall(connect_pkt)

            h_byte, ack = _mqtt_read_packet(sock)
            if (h_byte >> 4) != 2 or len(ack) < 2 or ack[1] != 0:
                raise RuntimeError(f"CONNACK MQTT refuse ({ack!r})")

            pkt_id = (pkt_id % 65000) + 1
            sub_body = (
                struct.pack("!H", pkt_id)
                + _mqtt_encode_str(active_tel_wild) + b"\x00"
                + _mqtt_encode_str(active_hist_wild) + b"\x00"
                + _mqtt_encode_str(active_sim_tel_wild) + b"\x00"
                + _mqtt_encode_str(active_sim_hist_wild) + b"\x00"
            )
            sub_pkt = b"\x82" + _mqtt_encode_len(len(sub_body)) + sub_body
            sock.sendall(sub_pkt)

            with mqtt_lock:
                mqtt_socket = sock
                mqtt_connected = True
                mqtt_last_error = None

            print(f"[MQTT CONNECTE] Abonne a {active_broker}:{active_port} ({active_tel_wild}, {active_sim_tel_wild})")
            publish_active_sim_config()
            last_ping = time.monotonic()

            while not _stop_event.is_set():
                if (
                    active_broker != MQTT_BROKER
                    or active_port != MQTT_PORT
                    or active_tel_wild != MQTT_TOPIC_TELEMETRY_WILD
                ):
                    break

                now_m = time.monotonic()
                if now_m - last_ping >= 20.0:
                    with mqtt_lock:
                        sock.sendall(b"\xc0\x00")  # PINGREQ
                    last_ping = now_m

                try:
                    h_byte, data = _mqtt_read_packet(sock)
                except socket.timeout:
                    continue

                pkt_type = (h_byte >> 4) & 0x0F
                if pkt_type == 3:  # PUBLISH
                    qos = (h_byte >> 1) & 0x03
                    if len(data) < 2:
                        continue
                    t_len = struct.unpack("!H", data[0:2])[0]
                    topic = data[2:2 + t_len].decode("utf-8", errors="replace")
                    pos = 2 + t_len
                    if qos > 0 and len(data) >= pos + 2:
                        pub_id = struct.unpack("!H", data[pos:pos + 2])[0]
                        pos += 2
                        if qos == 1:
                            with mqtt_lock:
                                sock.sendall(b"\x40\x02" + struct.pack("!H", pub_id))
                    raw_msg = data[pos:].decode("utf-8", errors="replace").strip()
                    if raw_msg:
                        try:
                            payload = json.loads(raw_msg)
                            if isinstance(payload, dict):
                                parts = topic.split("/")
                                if len(parts) >= 4 and parts[1].lower() == "sim":
                                    if not payload.get("device_id") and not payload.get("id_boitier"):
                                        payload["device_id"] = parts[2]
                                    payload.setdefault("mode", "sim")
                                elif len(parts) >= 2 and not payload.get("device_id") and not payload.get("id_boitier"):
                                    payload["device_id"] = parts[1]
                                if topic.endswith("/history"):
                                    payload["differe"] = True
                                else:
                                    payload.setdefault("differe", False)
                                mqtt_last_message_at = datetime.now().astimezone().isoformat()
                                process_telemetry_payload(payload, source="mqtt", topic=topic)
                        except Exception as parse_err:
                            print(f"[MQTT RX] Trame JSON ignoree sur {topic} : {parse_err}")
                elif pkt_type == 9:  # SUBACK
                    print(f"[MQTT] Abonnement confirme par {MQTT_BROKER} (SUBACK)")
                elif pkt_type == 13:  # PINGRESP
                    pass
        except Exception as exc:
            err_str = f"{type(exc).__name__}: {exc}"
            with mqtt_lock:
                mqtt_connected = False
                mqtt_last_error = err_str
            now = time.time()
            if now - mqtt_last_error_log_at >= 20:
                print(f"[MQTT] Reconnexion au broker {MQTT_BROKER}:{MQTT_PORT} ({err_str})...")
                mqtt_last_error_log_at = now
            _stop_event.wait(3)
        finally:
            with mqtt_lock:
                if mqtt_socket is sock:
                    mqtt_socket = None
                mqtt_connected = False
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass

def _get_admin_emails():
    """Retourne les adresses e-mail des administrateurs actifs (ou variable SMTP_ADMIN_EMAIL)."""
    emails = [
        str(u.get("email") or "").strip()
        for u in state["users"].values()
        if u.get("role") == "admin" and u.get("actif", True) and "@" in str(u.get("email") or "")
    ]
    env_fallback = str(os.environ.get("SMTP_ADMIN_EMAIL") or "").strip()
    if env_fallback and env_fallback not in emails:
        emails.append(env_fallback)
    return emails

def _smtp_is_configured():
    return bool(os.environ.get("SMTP_HOST", "").strip() and os.environ.get("SMTP_USER", "").strip() and os.environ.get("SMTP_PASSWORD", "").strip())

def _https_email_is_configured():
    return bool(
        os.environ.get("BREVO_API_KEY", "").strip()
        or os.environ.get("RESEND_API_KEY", "").strip()
    )

def _email_delivery_is_configured():
    return _smtp_is_configured() or _https_email_is_configured()

def save_smtp_env_file(values):
    """Relie et persiste directement les variables SMTP dans os.environ et dans interface/.env."""
    cleaned = {}
    for key in SMTP_ENV_KEYS:
        if key in values and values[key] is not None:
            cleaned[key] = str(values[key]).replace("\r", "").replace("\n", "").strip()
            os.environ[key] = cleaned[key]
            if cleaned[key]:
                _dotenv_loaded_keys.add(key)
            else:
                _dotenv_loaded_keys.discard(key)

    existing_lines = []
    seen = set()
    if os.path.isfile(ENV_FILE):
        try:
            with open(ENV_FILE, "r", encoding="utf-8") as f:
                for raw in f:
                    s = raw.strip()
                    if s and not s.startswith("#") and "=" in s:
                        k = s.split("=", 1)[0].strip()
                        if k in SMTP_ENV_KEYS:
                            v = cleaned.get(k, os.environ.get(k, ""))
                            existing_lines.append(f"{k}={v}\n")
                            seen.add(k)
                            continue
                    existing_lines.append(raw if raw.endswith("\n") else (raw + "\n"))
        except Exception:
            existing_lines = []
            seen = set()

    if not existing_lines:
        existing_lines.append("# Configuration SMTP chargee automatiquement au demarrage par server.py\n")

    for k in SMTP_ENV_KEYS:
        if k not in seen:
            v = cleaned.get(k, os.environ.get(k, ""))
            existing_lines.append(f"{k}={v}\n")

    tmp_env = f"{ENV_FILE}.tmp"
    with open(tmp_env, "w", encoding="utf-8") as f:
        f.writelines(existing_lines)
    os.replace(tmp_env, ENV_FILE)
    return get_smtp_config_summary()

def get_smtp_config_summary():
    """Retourne l'etat courant des variables d'environnement SMTP sans exposer le mot de passe."""
    host = os.environ.get("SMTP_HOST", "").strip()
    user = os.environ.get("SMTP_USER", "").strip()
    pwd = os.environ.get("SMTP_PASSWORD", "").strip()
    port_raw = os.environ.get("SMTP_PORT", "587").strip() or "587"
    try:
        port_num = int(port_raw)
    except ValueError:
        port_num = 587
    from_addr = os.environ.get("SMTP_FROM", "").strip() or user
    use_ssl = os.environ.get("SMTP_USE_SSL", "").strip().lower() in ("1", "true", "yes") or port_num == 465
    admin_env = os.environ.get("SMTP_ADMIN_EMAIL", "").strip()
    https_cfg = _https_email_is_configured()
    smtp_cfg = bool(host and user and pwd)
    configured = smtp_cfg or https_cfg
    if not configured:
        source = "non_configure"
    elif https_cfg and not smtp_cfg:
        source = "api_https"
    elif "SMTP_HOST" in _dotenv_loaded_keys or "SMTP_USER" in _dotenv_loaded_keys:
        source = ".env"
    else:
        source = "env_systeme"
    return {
        "configured": configured,
        "smtp_configured": smtp_cfg,
        "https_api_configured": https_cfg,
        "source": source,
        "env_file_exists": os.path.isfile(ENV_FILE),
        "host": host,
        "port": port_num,
        "user": user,
        "password_set": bool(pwd),
        "password_masked": ("••••••••" if pwd else ""),
        "from": from_addr,
        "use_ssl": use_ssl,
        "smtp_admin_email": admin_env,
        "effective_admin_emails": _get_admin_emails(),
    }

def _send_smtp_sync(to_emails, subject, html_body, text_body):
    """Envoie un e-mail HTML via smtplib en utilisant directement les variables SMTP."""
    smtp_host = os.environ.get("SMTP_HOST", "").strip()
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    smtp_pass = os.environ.get("SMTP_PASSWORD", "").strip()
    if not (smtp_host and smtp_user and smtp_pass and to_emails):
        raise ValueError("Variables SMTP incompletes (SMTP_HOST, SMTP_USER, SMTP_PASSWORD ou destinataire manquant).")
    try:
        smtp_port = int(os.environ.get("SMTP_PORT", "587"))
    except ValueError:
        smtp_port = 587
    smtp_from = os.environ.get("SMTP_FROM", "").strip() or smtp_user
    use_ssl = os.environ.get("SMTP_USE_SSL", "").strip().lower() in ("1", "true", "yes") or smtp_port == 465

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = f"OBU Monitor <{smtp_from}>"
    msg["To"] = ", ".join(to_emails)
    msg.attach(MIMEText(text_body, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    if use_ssl:
        with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=8) as srv_mail:
            srv_mail.login(smtp_user, smtp_pass)
            srv_mail.sendmail(smtp_from, to_emails, msg.as_string())
    else:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=8) as srv_mail:
            srv_mail.starttls()
            srv_mail.login(smtp_user, smtp_pass)
            srv_mail.sendmail(smtp_from, to_emails, msg.as_string())

def _send_via_https_api(to_emails, subject, html_body, text_body):
    """Envoie l'e-mail via API HTTP (port 443, compatible Render Free Tier sans blocage SMTP)."""
    brevo_key = os.environ.get("BREVO_API_KEY", "").strip()
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    from_addr = (
        os.environ.get("SMTP_FROM", "").strip()
        or os.environ.get("SMTP_USER", "").strip()
        or os.environ.get("EMAIL_FROM", "").strip()
    )
    if brevo_key:
        if not from_addr:
            admins = _get_admin_emails()
            from_addr = admins[0] if admins else ""
        if not from_addr:
            raise ValueError("Adresse d'expediteur requise (SMTP_FROM ou SMTP_USER) pour l'API Brevo.")
        payload = json.dumps({
            "sender": {"name": "OBU Monitor", "email": from_addr},
            "to": [{"email": addr} for addr in to_emails],
            "subject": subject,
            "htmlContent": html_body,
            "textContent": text_body,
        }).encode("utf-8")
        req = urllib.request.Request(
            "https://api.brevo.com/v3/smtp/email",
            data=payload,
            method="POST",
            headers={
                "Accept": "application/json",
                "Content-Type": "application/json",
                "User-Agent": "OBU-Monitor/1.0",
                "api-key": brevo_key,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                if resp.status >= 400:
                    raise RuntimeError(f"Erreur API Brevo HTTP {resp.status}")
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"Erreur API Brevo HTTP {err.code}: {detail or err.reason}")
        return
    if resend_key:
        sender = f"OBU Monitor <{from_addr}>" if from_addr else "OBU Monitor <onboarding@resend.dev>"
        payload = json.dumps({
            "from": sender,
            "to": to_emails,
            "subject": subject,
            "html": html_body,
            "text": text_body,
        }).encode("utf-8")
        req = urllib.request.Request(
            "https://api.resend.com/emails",
            data=payload,
            method="POST",
            headers={
                "Accept": "application/json",
                "Content-Type": "application/json",
                "User-Agent": "OBU-Monitor/1.0",
                "Authorization": f"Bearer {resend_key}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                if resp.status >= 400:
                    raise RuntimeError(f"Erreur API Resend HTTP {resp.status}")
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"Erreur API Resend HTTP {err.code}: {detail or err.reason}")
        return
    raise ValueError("Aucune API e-mail HTTPS configuree (BREVO_API_KEY ou RESEND_API_KEY).")

def _send_email_sync(to_emails, subject, html_body, text_body):
    """Tente l'envoi via SMTP puis via API HTTPS de secours si configuree."""
    if not to_emails:
        raise ValueError("Aucun destinataire e-mail administrateur defini.")
    if _smtp_is_configured():
        try:
            _send_smtp_sync(to_emails, subject, html_body, text_body)
            return "smtp"
        except Exception as smtp_err:
            if _https_email_is_configured():
                _send_via_https_api(to_emails, subject, html_body, text_body)
                return "https_api"
            raise smtp_err
    if _https_email_is_configured():
        _send_via_https_api(to_emails, subject, html_body, text_body)
        return "https_api"
    raise ValueError("Service e-mail non configure (configurez .env ou les variables SMTP/API).")

def _deliver_smtp_email_async(to_emails, subject, html_body, text_body):
    """Envoie l'e-mail HTML en arriere-plan si les variables SMTP ou API HTTPS sont definies."""
    if not (_email_delivery_is_configured() and to_emails):
        return

    def _worker():
        try:
            method = _send_email_sync(to_emails, subject, html_body, text_body)
            print(f"[SMTP OK] E-mail de confirmation envoye ({method}) a {', '.join(to_emails)}")
        except Exception as err:
            print(f"[SMTP ERREUR] Echec d'envoi e-mail : {err}")

    threading.Thread(target=_worker, daemon=True).start()

def send_admin_reset_email(target_username, token, base_url):
    """Prepare et envoie l'e-mail de confirmation administrateur avec bouton 'Valider'."""
    admin_emails = _get_admin_emails()
    approve_url = f"{base_url.rstrip('/')}/api/auth/approve-reset/{token}"
    reject_url = f"{base_url.rstrip('/')}/api/auth/reject-reset/{token}"
    now_lbl = datetime.now().astimezone().strftime("%d/%m/%Y à %H:%M:%S")
    safe_user = html_lib.escape(target_username)

    html_body = f"""<!DOCTYPE html>
<html lang="fr"><body style="margin:0;padding:28px;background:#f4f5f7;font-family:'DM Sans',system-ui,sans-serif;color:#111827;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;padding:28px;">
    <h2 style="margin:0 0 8px;color:#111827;font-size:20px;">Validation requise · Réinitialisation de mot de passe</h2>
    <p style="margin:0 0 16px;color:#52606d;font-size:14px;line-height:1.5;">
      L'utilisateur <strong>{safe_user}</strong> a demandé la réinitialisation de son mot de passe sur <strong>OBU Monitor</strong> le {now_lbl}.
    </p>
    <div style="margin:24px 0;text-align:center;">
      <a href="{approve_url}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 24px;">
        Valider la demande de réinitialisation
      </a>
    </div>
    <p style="margin:0 0 12px;color:#52606d;font-size:12.5px;">
      Une fois validée, la page de l'utilisateur débloquera automatiquement le formulaire de création de nouveau mot de passe. Ce lien expire dans 15 minutes.
    </p>
    <p style="margin:0;font-size:12px;color:#52606d;">
      Vous n'êtes pas à l'origine de cette demande ? <a href="{reject_url}" style="color:#dc2626;">Refuser la demande</a>
    </p>
  </div>
</body></html>"""
    text_body = (
        f"Demande de reinitialisation pour '{target_username}' ({now_lbl}).\n"
        f"Valider la demande : {approve_url}\n"
        f"Refuser : {reject_url}\n"
    )

    print("=" * 72)
    print(f"[AUTH RESET] Demande creee pour '{target_username}' | Admins: {admin_emails or ['aucun']}")
    print(f"[AUTH RESET] Bouton VALIDER (Admin) : {approve_url}")
    print(f"[AUTH RESET] Lien REFUSER           : {reject_url}")
    print("=" * 72)

    email_sent = False
    email_error = None
    if not admin_emails:
        email_error = "Aucune adresse e-mail administrateur definie."
    elif not _email_delivery_is_configured():
        email_error = "Configuration SMTP ou API e-mail absente (.env introuvable ou variables non definies)."
    else:
        try:
            method = _send_email_sync(
                admin_emails,
                f"[OBU Monitor] Valider la réinitialisation de {target_username}",
                html_body,
                text_body,
            )
            email_sent = True
            print(f"[SMTP OK] E-mail de confirmation envoye ({method}) a {', '.join(admin_emails)}")
        except Exception as err:
            email_error = str(err)
            print(f"[SMTP ERREUR] Echec d'envoi e-mail : {err}")

    return admin_emails, approve_url, email_sent, email_error

def _render_reset_decision_html(title, message, ok=True):
    accent = "#0f766e" if ok else "#dc2626"
    soft = "#dcfce7" if ok else "#fee2e2"
    return f"""<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>{html_lib.escape(title)} · OBU Monitor</title>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;600;700&display=swap" rel="stylesheet">
</head><body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#f4f5f7;font-family:'DM Sans',system-ui,sans-serif;color:#111827;">
  <div style="max-width:480px;width:100%;background:#ffffff;padding:32px;text-align:center;">
    <div style="width:52px;height:52px;margin:0 auto 16px;background:{soft};color:{accent};display:grid;place-items:center;font-size:24px;font-weight:700;">{"✓" if ok else "✕"}</div>
    <h1 style="margin:0 0 10px;font-size:22px;">{html_lib.escape(title)}</h1>
    <p style="margin:0 0 22px;color:#52606d;font-size:14px;line-height:1.55;">{html_lib.escape(message)}</p>
    <a href="/admin.html" style="display:inline-block;padding:11px 20px;background:{accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;">Ouvrir la console Admin</a>
  </div>
</body></html>"""

class VigieAPIHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".json": "application/json; charset=utf-8",
        ".webmanifest": "application/manifest+json; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".svg": "image/svg+xml",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def end_headers(self):
        # Desactive tout cache navigateur pour garantir un affichage reel
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def _send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key")
        self.end_headers()
        self.wfile.write(body)

    def _send_html(self, html_str, status=200):
        body = html_str.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _get_public_base_url(self):
        env_url = str(os.environ.get("VIGIE_PUBLIC_URL") or os.environ.get("RENDER_EXTERNAL_URL") or "").strip().rstrip("/")
        if env_url:
            return env_url
        proto = str(self.headers.get("X-Forwarded-Proto") or "http").split(",")[0].strip().lower()
        if proto not in ("http", "https"):
            proto = "http"
        host_hdr = str(self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or f"localhost:{PORT}").split(",")[0].strip()
        return f"{proto}://{host_hdr}"

    def _resolve_reset_request(self, token):
        req = state["reset_requests"].get(token)
        if not req:
            return None
        if req.get("status") in ("PENDING", "APPROVED") and time.time() > float(req.get("expires_ts", 0)):
            req["status"] = "EXPIRED"
            save_data()
        return req

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key")
        self.end_headers()

    def do_POST(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        content_length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(content_length).decode("utf-8")) if content_length > 0 else {}

        # 1. Authentification
        if u.path in ("/api/v1/auth/login", "/api/login"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            username = body.get("username", "").strip()
            password = body.get("password", "")
            user = state["users"].get(username)
            if not user:
                user = next(
                    (usr for usr in state["users"].values() if str(usr.get("username", "")).lower() == username.lower()),
                    None
                )
            if user and user.get("password") == password and user.get("actif", True):
                self._send_json({
                    "token": "tok_" + str(int(time.time())),
                    "user": {"username": user["username"], "email": user["email"], "role": user.get("role", "operateur")}
                })
            else:
                self._send_json({"message": "Identifiants invalides ou compte desactive."}, 401)
            return

        # 1b. Mot de passe oublie : demande d'approbation par e-mail Administrateur
        elif u.path in ("/api/v1/auth/forgot-password", "/api/auth/forgot-password"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            raw_username = str(body.get("username") or body.get("targetUsername") or "").strip()
            if not raw_username:
                self._send_json({"message": "Nom d'utilisateur requis."}, 400)
                return
            user = next(
                (usr for usr in state["users"].values() if str(usr.get("username", "")).lower() == raw_username.lower()),
                None
            )
            if not user:
                self._send_json({"message": "Aucun compte ne porte ce nom d'utilisateur."}, 404)
                return
            if not user.get("actif", True):
                self._send_json({"message": "Ce compte est desactive. Contactez l'administrateur."}, 403)
                return

            now_str = datetime.now().astimezone().isoformat()
            token = secrets.token_urlsafe(24)
            req_entry = {
                "token": token,
                "username": user["username"],
                "user_email": user.get("email", ""),
                "status": "PENDING",
                "created_at": now_str,
                "expires_ts": time.time() + RESET_TOKEN_TTL_S,
                "approved_at": None
            }
            state["reset_requests"][token] = req_entry
            save_data("prod")
            admin_emails, _, email_sent, email_error = send_admin_reset_email(user["username"], token, self._get_public_base_url())
            self._send_json({
                "status": "PENDING",
                "token": token,
                "username": user["username"],
                "admin_emails_count": len(admin_emails),
                "email_sent_via_smtp": email_sent,
                "email_error": email_error,
                "message": (
                    "Demande envoyée à l'administrateur. En attente de validation."
                    if email_sent
                    else "Demande enregistrée, mais l'envoi automatique de l'e-mail a échoué."
                )
            })
            return

        # 1c. Finalisation nouveau mot de passe (uniquement si approuve par l'Administrateur)
        elif u.path in ("/api/v1/auth/reset-password", "/api/auth/reset-password"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            token = str(body.get("token") or "").strip()
            new_pw = str(body.get("password") or "")
            confirm_pw = body.get("confirm_password")
            if not token:
                self._send_json({"message": "Jeton de réinitialisation requis."}, 400)
                return
            req_entry = self._resolve_reset_request(token)
            if not req_entry:
                self._send_json({"message": "Demande introuvable ou invalide."}, 404)
                return
            if req_entry["status"] == "PENDING":
                self._send_json({"message": "Validation administrateur toujours en attente."}, 403)
                return
            if req_entry["status"] != "APPROVED":
                self._send_json({"message": f"Ce lien n'est plus utilisable ({req_entry['status']}). Refaites une demande."}, 400)
                return
            if len(new_pw) < 6:
                self._send_json({"message": "Le mot de passe doit contenir au moins 6 caractères."}, 400)
                return
            if confirm_pw is not None and str(confirm_pw) != new_pw:
                self._send_json({"message": "Les deux mots de passe ne correspondent pas."}, 400)
                return

            target_usr = state["users"].get(req_entry["username"])
            if not target_usr:
                self._send_json({"message": "Utilisateur introuvable."}, 404)
                return
            target_usr["password"] = new_pw
            req_entry["status"] = "USED"
            req_entry["used_at"] = datetime.now().astimezone().isoformat()
            save_data("prod")
            print(f"[AUTH RESET] Mot de passe mis a jour pour '{req_entry['username']}'.")
            self._send_json({"status": "ok", "message": "Mot de passe modifié avec succès."})
            return

        # 1d. Validation ou refus d'une demande depuis la console Admin
        elif u.path.startswith("/api/v1/admin/reset-requests/") and (u.path.endswith("/approve") or u.path.endswith("/reject")):
            sync_from_neon_if_newer(min_interval_s=0.0)
            parts = u.path.strip("/").split("/")
            token = unquote(parts[4]) if len(parts) >= 6 else ""
            action = parts[-1]
            req_entry = self._resolve_reset_request(token)
            if not req_entry:
                self._send_json({"message": "Demande introuvable."}, 404)
                return
            if req_entry["status"] in ("USED", "EXPIRED"):
                self._send_json({"message": f"Demande deja {req_entry['status']}."}, 400)
                return
            req_entry["status"] = "APPROVED" if action == "approve" else "REJECTED"
            req_entry["approved_at"] = datetime.now().astimezone().isoformat()
            save_data("prod")
            print(f"[AUTH RESET ADMIN] Demande '{req_entry['username']}' -> {req_entry['status']}")
            self._send_json({"status": req_entry["status"], "token": token, "username": req_entry["username"]})
            return

        # 2. Reception Telemetrie HTTP directe (routee vers prod ou sim selon mode / vehicule)
        elif u.path == "/api/v1/telemetry":
            q_mode = (q.get("mode", [None])[0] or "").strip()
            if q_mode and "mode" not in body:
                body["mode"] = q_mode
            process_telemetry_payload(body, source="http")
            self._send_json({"status": "ok", "timestamp_reception": datetime.now(timezone.utc).isoformat()})
            return

        # 3. Selection du vehicule actif pour la simulation Wokwi (+ publish bajaj/sim/active_config retain=True)
        elif u.path == "/api/v1/simulation/select":
            global active_vehicle_id
            vid = str(body.get("vehicle_id") or body.get("device_id") or body.get("id_boitier") or "").strip()
            veh_obj = state["sim_vehicles"].get(vid) or state["vehicles"].get(vid)
            if vid and not veh_obj:
                for pool in (state["sim_vehicles"], state["vehicles"]):
                    for cand in pool.values():
                        if vid.lower() in (
                            str(cand.get("id_boitier", "")).lower(),
                            str(cand.get("device_id", "")).lower(),
                            str(cand.get("imei", "")).lower(),
                        ):
                            veh_obj = cand
                            vid = cand.get("id_vehicule", vid)
                            break
                    if veh_obj:
                        break
            if not vid or not veh_obj:
                self._send_json({"message": f"Vehicule '{vid}' introuvable."}, 404)
                return
            active_vehicle_id = vid
            sent = send_wokwi_command(f"VEHICLE {vid}")
            active_cfg_sync = publish_active_sim_config(veh_obj)
            save_context_storage("sim")
            print(f"[SIMULATION] Vehicule actif defini sur : {vid} (Transmis a Wokwi: {sent})")
            self._send_json({
                "status": "ok",
                "active_vehicle": vid,
                "sent_to_wokwi": sent,
                "bridge_connected": bridge_connected,
                "active_config_sync": active_cfg_sync
            })
            return

        # 3b. Commandes de simulation (Vitesse / Fréquence / Réseau / Reset Mission)
        elif u.path == "/api/v1/control":
            cmd = body.get("command")
            val = body.get("value")
            sent = False
            command_str = ""
            if cmd == "speed" and val is not None:
                command_str = f"SPEED {float(val):.1f}"
                sent = send_wokwi_command(command_str)
            elif (cmd == "frequency" or cmd == "freq") and val is not None:
                command_str = f"SET_FREQ {float(val):.1f}"
                sent = send_wokwi_command(command_str)
            elif cmd == "network":
                online = bool(body.get("online", True))
                command_str = f"NETWORK {'1' if online else '0'}"
                sent = send_wokwi_command(command_str)
            elif cmd == "auto":
                command_str = "AUTO"
                sent = send_wokwi_command(command_str)
            elif cmd == "reset_mission":
                dev_id = str(body.get("device_id") or "BAJAJ-OBU-01").strip()
                ctx_mode = str(body.get("mode") or q.get("mode", ["prod"])[0]).strip().lower()
                command_str = f"RESET_ADMIN ({dev_id})"
                sent_serial = send_wokwi_command("RESET_ADMIN")
                topic_cmd = f"{MQTT_TOPIC_PREFIX}/sim/{dev_id}/command" if ctx_mode == "sim" else f"{MQTT_TOPIC_PREFIX}/{dev_id}/command"
                sent_mqtt = publish_mqtt_command(topic_cmd, {"reset_mission": 1})
                if ctx_mode == "sim":
                    publish_mqtt_command(f"{MQTT_TOPIC_PREFIX}/{dev_id}/command", {"reset_mission": 1})
                sent = bool(sent_serial or sent_mqtt)

            print(f"[COMMANDE DIAGNOSTIC] {command_str} (Envoye: {sent})")
            self._send_json({"status": "ok", "command": command_str, "sent": sent})
            return

        # 3c. Reinitialisation de mission a distance ciblee par boitier via MQTT + Serie
        elif u.path == "/api/v1/simulation/reset_mission":
            dev_id = str(body.get("device_id") or active_vehicle_id or "BAJAJ-OBU-01").strip()
            ctx_mode = str(body.get("mode") or q.get("mode", ["prod"])[0]).strip().lower()
            topic = f"{MQTT_TOPIC_PREFIX}/sim/{dev_id}/command" if ctx_mode == "sim" else f"{MQTT_TOPIC_PREFIX}/{dev_id}/command"
            sent_mqtt = publish_mqtt_command(topic, {"reset_mission": 1})
            if ctx_mode == "sim":
                publish_mqtt_command(f"{MQTT_TOPIC_PREFIX}/{dev_id}/command", {"reset_mission": 1})
            sent_serial = send_wokwi_command("RESET_ADMIN") if bridge_connected else False
            print(f"[ADMIN MISSION {ctx_mode.upper()}] Reset envoye a {dev_id} sur {topic} (MQTT={sent_mqtt}, Serie={sent_serial})")
            self._send_json({
                "status": "ok",
                "device_id": dev_id,
                "mode": ctx_mode,
                "topic": topic,
                "sent_mqtt": sent_mqtt,
                "sent_serial": sent_serial,
                "sent": bool(sent_mqtt or sent_serial)
            })
            return

        # 3d. Vider uniquement les donnees de test (simulation) sans toucher a la production
        elif u.path == "/api/v1/simulation/clear":
            state["sim_live"].clear()
            state["sim_tracks"].clear()
            state["sim_infractions"].clear()
            with sim_frames_lock:
                sim_raw_frames.clear()
            save_context_storage("sim")
            print("[SIMULATION] Donnees de test videes (live, tracks, alertes, console MQTT).")
            self._send_json({"status": "ok", "cleared": True})
            return

        # 4. Mise a jour de la position reelle (cloisonnee entre mode='sim' et mode='prod')
        elif u.path in ("/api/v1/simulation/location", "/api/v1/system/sync_location"):
            raw_lat = body.get("latitude", body.get("lat"))
            raw_lon = body.get("longitude", body.get("lng", body.get("lon")))
            try:
                lat = float(raw_lat)
                lon = float(raw_lon)
                if not (math.isfinite(lat) and math.isfinite(lon) and -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                    raise ValueError("Coordonnees hors limites")
            except (TypeError, ValueError):
                self._send_json({"message": "Latitude et longitude valides requises."}, 400)
                return

            req_mode = str(body.get("mode") or q.get("mode", [""])[0] or "").strip().lower()
            now_loc_dt = datetime.now().astimezone()
            target_dev = str(body.get("device_id") or body.get("vehicle_id") or "").strip()
            updated_vehicles = []

            contexts_to_update = ["sim"] if req_mode == "sim" else (["prod", "sim"] if req_mode in ("", "all") else ["prod"])
            if req_mode == "sim" or sim_host_location["latitude"] is None:
                sim_host_location["latitude"] = lat
                sim_host_location["longitude"] = lon
                sim_host_location["detected"] = True
                sim_host_location["source"] = "browser"
                send_wokwi_command(f"SET_POS {lat:.6f} {lon:.6f}")
            if req_mode != "sim":
                host_location["latitude"] = lat
                host_location["longitude"] = lon
                host_location["detected"] = True
                host_location["source"] = "browser"

            for cm in contexts_to_update:
                _, live_k, tracks_k, inf_k, _, _ = _ctx_keys(cm)
                for vid, live_entry in state[live_k].items():
                    if target_dev and vid != target_dev and live_entry.get("imei") != target_dev:
                        continue
                    if not live_entry.get("gps_hardware"):
                        live_entry["latitude"] = lat
                        live_entry["longitude"] = lon
                        live_entry["gps_source"] = "browser"
                        updated_vehicles.append(vid)

                for vid, pts in state[tracks_k].items():
                    if target_dev and vid != target_dev:
                        continue
                    last_non_hw = next(
                        (pt for pt in reversed(pts) if not pt.get("gps_hardware") and pt.get("latitude") is not None and pt.get("longitude") is not None),
                        None
                    )
                    if last_non_hw is not None:
                        jump_km = haversine_km(last_non_hw["latitude"], last_non_hw["longitude"], lat, lon)
                        prev_dt = _parse_ts_dt(last_non_hw.get("timestamp_reception") or last_non_hw.get("timestamp_capture"), now_loc_dt)
                        dt_s = abs((now_loc_dt - prev_dt).total_seconds()) if prev_dt else 0.0
                        if jump_km > 5.0 and dt_s < 60.0:
                            print(f"[GPS RESET SEGMENT {cm.upper()}] Localisation navigateur {vid} : saut de {jump_km:.1f} km en {dt_s:.1f} s -> reinitialisation du segment.")
                            last_pt = dict(pts[-1])
                            last_pt["latitude"] = lat
                            last_pt["longitude"] = lon
                            last_pt["gps_source"] = "browser"
                            last_pt["segment_reset"] = True
                            state[tracks_k][vid] = [last_pt]
                            continue
                    for pt in pts:
                        if not pt.get("gps_hardware") and (pt.get("latitude") is None or pt.get("longitude") is None):
                            pt["latitude"] = lat
                            pt["longitude"] = lon
                            pt["gps_source"] = "browser"
                for inf in state[inf_k]:
                    if target_dev and inf.get("id_vehicule") != target_dev:
                        continue
                    if inf.get("gps_source") != "hardware" and (inf.get("latitude") is None or inf.get("longitude") is None):
                        inf["latitude"] = lat
                        inf["longitude"] = lon
                        inf["gps_source"] = "browser"
                save_context_storage(cm)

            print(f"[LOCALISATION {req_mode or 'prod'}] Position navigateur recue : ({lat:.6f}, {lon:.6f}) -> vehicules mis a jour: {updated_vehicles}")
            self._send_json({
                "status": "ok",
                "latitude": lat,
                "longitude": lon,
                "updated_vehicles": updated_vehicles
            })
            return

        # 5. Administration - Creation Utilisateur
        elif u.path == "/api/v1/admin/users":
            sync_from_neon_if_newer(min_interval_s=0.0)
            username = body.get("username", "").strip()
            email = body.get("email", "").strip()
            password = body.get("password", "")
            role = body.get("role", "operateur")
            if not username or not password:
                self._send_json({"message": "Nom d'utilisateur et mot de passe requis."}, 400)
                return
            if username in state["users"]:
                self._send_json({"message": "Ce nom d'utilisateur est deja utilise."}, 409)
                return
            new_u = {
                "id": username,
                "username": username,
                "email": email,
                "password": password,
                "role": role,
                "actif": True
            }
            state["users"][username] = new_u
            save_data("prod")
            pub_u = dict(new_u)
            del pub_u["password"]
            self._send_json(pub_u, 201)
            return

        # 5b. Test envoi SMTP direct (Admin)
        elif u.path == "/api/v1/admin/smtp/test":
            to_override = str(body.get("to") or "").strip()
            recipients = [to_override] if (to_override and "@" in to_override) else _get_admin_emails()
            if not recipients:
                self._send_json({"message": "Aucune adresse e-mail administrateur definie (configurez l'email d'un admin ou SMTP_ADMIN_EMAIL)."}, 400)
                return
            if not _email_delivery_is_configured():
                self._send_json({"message": "Variables SMTP ou API e-mail incompletes."}, 400)
                return
            now_lbl = datetime.now().astimezone().strftime("%d/%m/%Y à %H:%M:%S")
            html_test = (
                f"<html><body style=\"font-family:Arial,sans-serif;padding:24px;color:#17221e;\">"
                f"<h2 style=\"margin:0 0 8px;color:#10b981;\">Test SMTP réussi · OBU Monitor</h2>"
                f"<p>La liaison directe entre <strong>OBU Monitor</strong> et votre serveur SMTP fonctionne ({now_lbl}).</p>"
                f"</body></html>"
            )
            txt_test = f"Test SMTP reussi sur OBU Monitor ({now_lbl})."
            try:
                method = _send_email_sync(recipients, "[OBU Monitor] Test de liaison SMTP", html_test, txt_test)
                print(f"[SMTP TEST OK] E-mail de test envoye ({method}) a {', '.join(recipients)}")
                self._send_json({
                    "status": "ok",
                    "recipients": recipients,
                    "message": f"E-mail de test envoyé avec succès à {', '.join(recipients)}."
                })
            except Exception as err:
                print(f"[SMTP TEST ERREUR] {err}")
                self._send_json({"message": f"Échec d'envoi SMTP : {err}"}, 502)
            return

        # 5. Enregistrement manuel d'un boitier (Flotte Prod & Flotte Simulation ?mode=sim)
        elif u.path in ("/api/v1/vehicles", "/api/v1/admin/vehicles"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            ctx_mode = q.get("mode", [body.get("mode", "prod")])[0]
            veh_k, _, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)

            vid = body.get("device_id") or body.get("id_vehicule") or body.get("id") or body.get("id_boitier")
            if not vid:
                self._send_json({"message": "Identifiant du boitier (id_boitier / device_id) requis."}, 400)
                return
            vid = str(vid).strip()
            if vid in state[veh_k]:
                self._send_json({"message": f"L'identifiant '{vid}' existe deja."}, 409)
                return

            key = generate_api_key()
            max_s = body.get("speed_limit", body.get("vitesse_max_kmh", body.get("maxSpeed")))
            speed_limit_val = float(max_s) if max_s not in (None, "") else float(state[settings_k].get("limite_vitesse_kmh", 50.0))
            plate_val = str(body.get("plate") or body.get("plaque") or "").strip()
            driver_val = str(body.get("driver") or body.get("conducteur") or "").strip()
            status_val = str(body.get("status") or "offline").strip() or "offline"
            id_boitier_val = str(body.get("id_boitier") or body.get("imei") or vid).strip() or vid
            sim_val = str(body.get("numero_sim") or body.get("sim") or "").strip()
            diam_mm = body.get("diametre_pneu_mm", body.get("diametre_mm", 410.0))
            nb_aimants = body.get("nb_aimants", 4)
            name_val = str(body.get("nom") or body.get("name") or (f"Test {vid}" if norm_mode == "sim" else f"Véhicule {vid}")).strip()

            new_veh = enrich_vehicle_physics({
                "id_vehicule": vid,
                "device_id": vid,
                "nom": name_val,
                "plaque": plate_val,
                "plate": plate_val,
                "conducteur": driver_val,
                "driver": driver_val,
                "vitesse_max_kmh": speed_limit_val,
                "speed_limit": speed_limit_val,
                "status": status_val,
                "imei": id_boitier_val,
                "id_boitier": id_boitier_val,
                "numero_sim": sim_val,
                "diametre_pneu_mm": diam_mm,
                "nb_aimants": nb_aimants,
                "mode": norm_mode,
                "latitude": None,
                "longitude": None,
                "cle_api": key
            }, speed_limit_val)
            state[veh_k][vid] = new_veh
            if norm_mode == "prod":
                state["unpaired_devices"].pop(vid, None)
            sync_res = publish_obu_config(new_veh, state[settings_k], ctx_mode=norm_mode)
            save_data(norm_mode)
            print(f"[FLOTTE {norm_mode.upper()}] Nouveau boitier : {vid} ({name_val}) | SIM: {sim_val or '-'} | Pneu: {new_veh['diametre_pneu_mm']} mm | Limite: {new_veh['vitesse_max_kmh']} km/h")
            resp_obj = dict(new_veh)
            resp_obj["config_sync"] = sync_res
            self._send_json(resp_obj, 201)
            return

        # 5b. Synchronisation manuelle de configuration vers un boitier OBU
        elif (u.path.startswith("/api/v1/vehicles/") or u.path.startswith("/api/v1/admin/vehicles/")) and u.path.endswith("/sync-config"):
            parts = u.path.strip("/").split("/")
            # /api/v1/vehicles/<vid>/sync-config OR /api/v1/admin/vehicles/<vid>/sync-config
            vid = unquote(parts[3] if parts[2] == "vehicles" else parts[4])
            ctx_mode = q.get("mode", [body.get("mode", "prod")])[0]
            veh_k, _, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)
            if vid not in state[veh_k]:
                self._send_json({"message": "Vehicule introuvable."}, 404)
                return
            veh = state[veh_k][vid]
            sync_res = publish_obu_config(veh, state[settings_k], ctx_mode=norm_mode)
            save_data(norm_mode)
            self._send_json({"id": vid, "config_sync_status": veh["config_sync_status"], "config_sync": sync_res})
            return

        # 6. Administration - Regenerer cle de vehicule
        elif u.path.startswith("/api/v1/admin/vehicles/") and u.path.endswith("/regenerate-key"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            parts = u.path.split("/")
            vid = unquote(parts[4])
            ctx_mode = q.get("mode", [body.get("mode", "prod")])[0]
            veh_k, _, _, _, _, norm_mode = _ctx_keys(ctx_mode)
            if vid not in state[veh_k]:
                self._send_json({"message": "Vehicule introuvable."}, 404)
                return
            new_key = generate_api_key()
            state[veh_k][vid]["cle_api"] = new_key
            save_data(norm_mode)
            self._send_json({"id": vid, "cle_api": new_key, "key": new_key})
            return

        self._send_json({"message": "Route non trouvee"}, 404)

    def do_PATCH(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        content_length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(content_length).decode("utf-8")) if content_length > 0 else {}

        # 1. Mise a jour utilisateur (inclut email administrateur modifiable)
        if u.path.startswith("/api/v1/admin/users/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            username = unquote(u.path[len("/api/v1/admin/users/"):])
            if username not in state["users"]:
                self._send_json({"message": "Utilisateur introuvable."}, 404)
                return
            user = state["users"][username]
            if "email" in body and body["email"] is not None:
                user["email"] = str(body["email"]).strip()
            if "role" in body:
                user["role"] = body["role"]
            if "actif" in body:
                user["actif"] = bool(body["actif"])
            if "password" in body and body["password"]:
                user["password"] = str(body["password"])
            save_data("prod")
            pub_u = dict(user)
            pub_u.pop("password", None)
            self._send_json(pub_u)
            return

        # 2. Mise a jour vehicule (Admin & Flotte publique) + downlink MQTT
        elif u.path.startswith("/api/v1/admin/vehicles/") or u.path.startswith("/api/v1/vehicles/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            prefix = "/api/v1/admin/vehicles/" if u.path.startswith("/api/v1/admin/vehicles/") else "/api/v1/vehicles/"
            vid = unquote(u.path[len(prefix):]).strip("/")
            ctx_mode = q.get("mode", [body.get("mode", "prod")])[0]
            veh_k, live_k, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)
            if vid not in state[veh_k]:
                self._send_json({"message": "Vehicule introuvable."}, 404)
                return
            veh = state[veh_k][vid]
            if "nom" in body or "name" in body:
                veh["nom"] = str(body.get("nom", body.get("name")) or vid).strip()
            if "plaque" in body or "plate" in body:
                p_val = str(body.get("plaque", body.get("plate")) or "").strip()
                veh["plaque"] = p_val
                veh["plate"] = p_val
            if "conducteur" in body or "driver" in body:
                d_val = str(body.get("conducteur", body.get("driver")) or "").strip()
                veh["conducteur"] = d_val
                veh["driver"] = d_val
            if "vitesse_max_kmh" in body or "maxSpeed" in body or "speed_limit" in body:
                raw_max = body.get("vitesse_max_kmh", body.get("maxSpeed", body.get("speed_limit")))
                veh["vitesse_max_kmh"] = float(raw_max) if raw_max not in (None, "") else None
            if "imei" in body or "id_boitier" in body:
                id_b = str(body.get("id_boitier") or body.get("imei") or vid).strip()
                veh["imei"] = id_b
                veh["id_boitier"] = id_b
            if "numero_sim" in body or "sim" in body:
                veh["numero_sim"] = str(body.get("numero_sim", body.get("sim")) or "").strip()
            if "diametre_pneu_mm" in body or "diametre_mm" in body:
                veh["diametre_pneu_mm"] = body.get("diametre_pneu_mm", body.get("diametre_mm"))
            if "nb_aimants" in body:
                veh["nb_aimants"] = body.get("nb_aimants")

            enrich_vehicle_physics(veh, state[settings_k].get("limite_vitesse_kmh", 50.0))

            if vid in state[live_k]:
                state[live_k][vid]["nom"] = veh["nom"]
                state[live_k][vid]["plaque"] = veh["plaque"]
                state[live_k][vid]["vitesse_max_kmh"] = veh["vitesse_max_kmh"]
                state[live_k][vid]["vitesse_prealerte_kmh"] = veh["vitesse_prealerte_kmh"]
                state[live_k][vid]["id_boitier"] = veh.get("id_boitier", vid)

            sync_res = publish_obu_config(veh, state[settings_k], ctx_mode=norm_mode)
            save_data(norm_mode)
            resp_obj = dict(veh)
            resp_obj["config_sync"] = sync_res
            self._send_json(resp_obj)
            return

        self._send_json({"message": "Route non trouvee"}, 404)

    def do_PUT(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        content_length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(content_length).decode("utf-8")) if content_length > 0 else {}

        # Mise a jour des parametres globaux (prod ou sim selon ?mode=)
        if u.path == "/api/v1/admin/smtp":
            updates = {}
            if "host" in body or "SMTP_HOST" in body:
                updates["SMTP_HOST"] = body.get("host", body.get("SMTP_HOST")) or ""
            if "port" in body or "SMTP_PORT" in body:
                try:
                    p_val = int(body.get("port", body.get("SMTP_PORT")) or 587)
                    if 1 <= p_val <= 65535:
                        updates["SMTP_PORT"] = str(p_val)
                except (TypeError, ValueError):
                    updates["SMTP_PORT"] = "587"
            if "user" in body or "SMTP_USER" in body:
                updates["SMTP_USER"] = body.get("user", body.get("SMTP_USER")) or ""
            pwd_val = body.get("password", body.get("SMTP_PASSWORD"))
            if pwd_val is not None and (str(pwd_val).strip() != "" or body.get("clear_password")):
                updates["SMTP_PASSWORD"] = str(pwd_val).strip()
            if "from" in body or "SMTP_FROM" in body:
                updates["SMTP_FROM"] = body.get("from", body.get("SMTP_FROM")) or ""
            if "use_ssl" in body or "SMTP_USE_SSL" in body:
                raw_ssl = body.get("use_ssl", body.get("SMTP_USE_SSL"))
                is_ssl = raw_ssl if isinstance(raw_ssl, bool) else str(raw_ssl).strip().lower() in ("1", "true", "yes")
                updates["SMTP_USE_SSL"] = "true" if is_ssl else "false"
            if "smtp_admin_email" in body or "SMTP_ADMIN_EMAIL" in body:
                updates["SMTP_ADMIN_EMAIL"] = body.get("smtp_admin_email", body.get("SMTP_ADMIN_EMAIL")) or ""
            summary = save_smtp_env_file(updates)
            print(f"[SMTP CONFIG] Variables mises a jour dans {ENV_FILE} (configured={summary['configured']}, host={summary['host'] or '-'})")
            self._send_json(summary)
            return

        if u.path == "/api/v1/settings":
            sync_from_neon_if_newer(min_interval_s=0.0)
            ctx_mode = q.get("mode", [body.get("mode", "prod")])[0]
            veh_k, _, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)
            target_s = state[settings_k]
            if "limite_vitesse_kmh" in body:
                target_s["limite_vitesse_kmh"] = float(body["limite_vitesse_kmh"])
            if "vitesse_reference" in body:
                target_s["vitesse_reference"] = str(body["vitesse_reference"])
            if "hors_ligne_apres_s" in body:
                target_s["hors_ligne_apres_s"] = int(body["hors_ligne_apres_s"])
            if "tolerance_kmh" in body:
                target_s["tolerance_kmh"] = float(body["tolerance_kmh"])
            if "actualisation_s" in body:
                target_s["actualisation_s"] = int(body["actualisation_s"])
            if "frequence_envoi_s" in body:
                target_s["frequence_envoi_s"] = max(1, int(body["frequence_envoi_s"]))
            if "intervalle_sd_s" in body:
                target_s["intervalle_sd_s"] = max(1, int(body["intervalle_sd_s"]))
            if "delai_arret_s" in body:
                target_s["delai_arret_s"] = max(5, int(body["delai_arret_s"]))
            if "seuil_ecart_hall_gps_pct" in body:
                target_s["seuil_ecart_hall_gps_pct"] = max(1.0, min(100.0, float(body["seuil_ecart_hall_gps_pct"])))
            if "mqtt_broker" in body and str(body["mqtt_broker"]).strip():
                target_s["mqtt_broker"] = str(body["mqtt_broker"]).strip()
            if "mqtt_port" in body:
                try:
                    p = int(body["mqtt_port"])
                    if 1 <= p <= 65535:
                        target_s["mqtt_port"] = p
                except (TypeError, ValueError):
                    pass
            if "mqtt_topic_prefix" in body and str(body["mqtt_topic_prefix"]).strip():
                target_s["mqtt_topic_prefix"] = str(body["mqtt_topic_prefix"]).strip().strip("/") or "bajaj"

            if norm_mode == "prod":
                _apply_mqtt_settings(reconnect=True)
            # Pousse la mise a jour des parametres generaux sur tous les boitiers OBU du contexte
            for veh in state[veh_k].values():
                publish_obu_config(veh, target_s, ctx_mode=norm_mode)
            save_data(norm_mode)
            print(f"[REGLAGES {norm_mode.upper()}] Nouveaux parametres enregistres : {target_s}")
            self._send_json(target_s)
            return

        self._send_json({"message": "Route non trouvee"}, 404)

    def do_DELETE(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)

        # 1. Suppression utilisateur
        if u.path.startswith("/api/v1/admin/users/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            username = unquote(u.path[len("/api/v1/admin/users/"):])
            if username in state["users"]:
                del state["users"][username]
                save_data("prod")
                self._send_json({"status": "deleted"})
            else:
                self._send_json({"message": "Utilisateur introuvable."}, 404)
            return

        # 2. Suppression vehicule (Prod ou Banc de Test selon ?mode=sim)
        elif u.path.startswith("/api/v1/vehicles/") or u.path.startswith("/api/v1/admin/vehicles/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            prefix = "/api/v1/vehicles/" if u.path.startswith("/api/v1/vehicles/") else "/api/v1/admin/vehicles/"
            vid = unquote(u.path[len(prefix):]).strip("/")
            ctx_mode = q.get("mode", ["prod"])[0]
            veh_k, live_k, tracks_k, inf_k, _, norm_mode = _ctx_keys(ctx_mode)
            if vid in state[veh_k]:
                veh_obj = state[veh_k].pop(vid)
                id_b = veh_obj.get("id_boitier") or vid
                state["pending_configs"].pop(id_b, None)
                state[live_k].pop(vid, None)
                state[tracks_k].pop(vid, None)
                state[inf_k] = [inf for inf in state[inf_k] if inf.get("id_vehicule") != vid]
                save_data(norm_mode)
                print(f"[FLOTTE {norm_mode.upper()}] Boitier supprime : {vid}")
                self._send_json({"status": "deleted", "device_id": vid, "mode": norm_mode})
            else:
                self._send_json({"message": "Vehicule introuvable."}, 404)
            return

        self._send_json({"message": "Route non trouvee"}, 404)

    def do_HEAD(self):
        u = urlparse(self.path)
        if u.path == "/health":
            with mqtt_lock:
                m_conn = mqtt_connected
            neon_conn_ok, neon_err = _get_neon_health_status()
            body = json.dumps({
                "status": "ok",
                "mqtt_connected": m_conn,
                "neon_connected": neon_conn_ok,
                "neon_error": neon_err,
            }, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            return
        super().do_HEAD()

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)

        # Healthcheck leger pour Render / UptimeRobot (sans authentification)
        if u.path == "/health":
            with mqtt_lock:
                m_conn = mqtt_connected
            neon_conn_ok, neon_err = _get_neon_health_status()
            self._send_json({
                "status": "ok",
                "mqtt_connected": m_conn,
                "neon_connected": neon_conn_ok,
                "neon_error": neon_err,
            })
            return

        # Redirection racine / vers /app.html
        if u.path == "/" or u.path == "":
            self.send_response(302)
            self.send_header("Location", "/app.html")
            self.end_headers()
            return

        # 0. Statut & Validation de reinitialisation mot de passe (E-mail Administrateur)
        if u.path in ("/api/auth/reset-status", "/api/v1/auth/reset-status"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            token = str(q.get("token", [""])[0] or "").strip()
            if not token:
                self._send_json({"message": "Jeton requis."}, 400)
                return
            req_entry = self._resolve_reset_request(token)
            if not req_entry:
                self._send_json({"status": "INVALID", "message": "Demande introuvable."}, 404)
                return
            rem_s = max(0, int(float(req_entry.get("expires_ts", 0)) - time.time()))
            self._send_json({
                "status": req_entry["status"],
                "username": req_entry["username"],
                "expires_in_s": rem_s
            })
            return

        elif u.path.startswith("/api/auth/approve-reset/") or u.path.startswith("/api/v1/auth/approve-reset/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            prefix = "/api/auth/approve-reset/" if u.path.startswith("/api/auth/approve-reset/") else "/api/v1/auth/approve-reset/"
            token = unquote(u.path[len(prefix):]).strip("/")
            req_entry = self._resolve_reset_request(token)
            if not req_entry:
                self._send_html(_render_reset_decision_html("Lien invalide", "Cette demande de réinitialisation est introuvable ou a expiré.", ok=False), 404)
                return
            if req_entry["status"] in ("USED", "EXPIRED", "REJECTED"):
                self._send_html(_render_reset_decision_html("Lien expiré", f"Ce lien n'est plus actif (statut : {req_entry['status']}).", ok=False), 400)
                return
            req_entry["status"] = "APPROVED"
            req_entry["approved_at"] = datetime.now().astimezone().isoformat()
            save_data("prod")
            print(f"[AUTH RESET EMAIL] Validation administrateur confirmee pour '{req_entry['username']}'")
            self._send_html(_render_reset_decision_html(
                "Demande validée",
                f"La réinitialisation du mot de passe pour « {req_entry['username']} » est autorisée. L'utilisateur peut maintenant choisir un nouveau mot de passe.",
                ok=True
            ))
            return

        elif u.path.startswith("/api/auth/reject-reset/"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            token = unquote(u.path[len("/api/auth/reject-reset/"):]).strip("/")
            req_entry = self._resolve_reset_request(token)
            if not req_entry:
                self._send_html(_render_reset_decision_html("Demande introuvable", "Ce lien n'est plus valide.", ok=False), 404)
                return
            if req_entry["status"] == "PENDING":
                req_entry["status"] = "REJECTED"
                save_data("prod")
            self._send_html(_render_reset_decision_html(
                "Demande refusée",
                f"La réinitialisation pour « {req_entry['username']} » a été refusée.",
                ok=False
            ))
            return

        elif u.path == "/api/v1/admin/reset-requests":
            sync_from_neon_if_newer(min_interval_s=0.0)
            items = []
            for tok, req_entry in list(state["reset_requests"].items()):
                resolved = self._resolve_reset_request(tok)
                if resolved and resolved.get("status") in ("PENDING", "APPROVED"):
                    items.append({
                        "token": tok,
                        "username": resolved.get("username"),
                        "user_email": resolved.get("user_email", ""),
                        "status": resolved.get("status"),
                        "created_at": resolved.get("created_at")
                    })
            items.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
            self._send_json(items)
            return

        # 1. Parametres (prod ou sim selon ?mode=)
        if u.path == "/api/v1/settings":
            sync_from_neon_if_newer(min_interval_s=0.0)
            ctx_mode = q.get("mode", ["prod"])[0]
            _, _, _, _, settings_k, _ = _ctx_keys(ctx_mode)
            self._send_json(state[settings_k])
            return

        # 2. Utilisateurs (Admin)
        elif u.path == "/api/v1/admin/smtp":
            self._send_json(get_smtp_config_summary())
            return

        elif u.path == "/api/v1/admin/users":
            sync_from_neon_if_newer(min_interval_s=0.0)
            safe_users = []
            for usr in state["users"].values():
                c = dict(usr)
                c.pop("password", None)
                safe_users.append(c)
            self._send_json(safe_users)
            return

        # 3. Liste des vehicules enrichie avec statut live & physique (?mode=prod|sim)
        elif u.path == "/api/v1/vehicles":
            sync_from_neon_if_newer(min_interval_s=0.0)
            ctx_mode = q.get("mode", ["prod"])[0]
            veh_k, live_k, _, _, settings_k, norm_mode = _ctx_keys(ctx_mode)
            now_dt = datetime.now().astimezone()
            offline_after_s = float(state[settings_k].get("hors_ligne_apres_s", 35))
            enriched = []
            for v in state[veh_k].values():
                enrich_vehicle_physics(v, state[settings_k].get("limite_vitesse_kmh", 50.0))
                item = dict(v)
                vid = v.get("id_vehicule") or v.get("device_id")
                item.setdefault("device_id", vid)
                item.setdefault("plate", item.get("plaque", ""))
                item.setdefault("driver", item.get("conducteur", ""))
                item.setdefault("speed_limit", item.get("vitesse_max_kmh", 50.0))
                item["mode"] = norm_mode

                lv = state[live_k].get(vid)
                computed_status = "offline"
                if lv:
                    raw_seen = str(lv.get("timestamp_reception") or lv.get("derniere_maj") or "").strip()
                    is_recent = True
                    if raw_seen:
                        try:
                            seen_dt = datetime.fromisoformat(raw_seen.replace("Z", "+00:00"))
                            if seen_dt.tzinfo is None:
                                seen_dt = seen_dt.replace(tzinfo=now_dt.tzinfo)
                            is_recent = (now_dt - seen_dt).total_seconds() <= offline_after_s
                        except Exception:
                            is_recent = True
                    if is_recent:
                        spd = float(lv.get("vitesse_can") or lv.get("vitesse_gnss") or 0.0)
                        computed_status = "stopped" if spd < 1.0 else "online"
                item["status"] = computed_status
                enriched.append(item)
            self._send_json(enriched)
            return

        # 4. Positions reelles en direct (?mode=prod|sim)
        elif u.path == "/api/v1/vehicles/live":
            sync_from_neon_if_newer(min_interval_s=1.0)
            ctx_mode = q.get("mode", ["prod"])[0]
            _, live_k, _, _, _, _ = _ctx_keys(ctx_mode)
            self._send_json(list(state[live_k].values()))
            return

        # 5. Historique de trace (?mode=prod|sim&date=YYYY-MM-DD&start_time=HH:MM&end_time=HH:MM)
        elif u.path.startswith("/api/v1/vehicles/") and u.path.endswith("/track"):
            sync_from_neon_if_newer(min_interval_s=0.0)
            parts = u.path.split("/")
            vid = unquote(parts[4])
            ctx_mode = q.get("mode", ["prod"])[0]
            _, _, tracks_k, _, _, _ = _ctx_keys(ctx_mode)
            track_pts = state[tracks_k].get(vid, [])
            req_date = (q.get("date", [None])[0] or "").strip()
            start_t = (q.get("start_time", [None])[0] or "").strip()
            end_t = (q.get("end_time", [None])[0] or "").strip()
            if req_date:
                track_pts = [
                    pt for pt in track_pts
                    if str(pt.get("timestamp_capture") or "")[:10] == req_date
                    or str(pt.get("timestamp_reception") or "")[:10] == req_date
                ]
            if start_t or end_t:
                filtered_pts = []
                for pt in track_pts:
                    raw_t = str(pt.get("timestamp_capture") or pt.get("timestamp_reception") or "")
                    hhmm = raw_t[11:16] if len(raw_t) >= 16 else ""
                    if not hhmm:
                        continue
                    if start_t and hhmm < start_t:
                        continue
                    if end_t and hhmm > end_t:
                        continue
                    filtered_pts.append(pt)
                track_pts = filtered_pts
            self._send_json(track_pts)
            return

        # 6. Infractions (?mode=prod|sim&date=&start_time=&end_time=)
        elif u.path == "/api/v1/infractions":
            sync_from_neon_if_newer(min_interval_s=0.0)
            ctx_mode = q.get("mode", ["prod"])[0]
            _, _, _, inf_k, _, _ = _ctx_keys(ctx_mode)
            vid = q.get("vehicle_id", [None])[0]
            req_date = (q.get("date", [None])[0] or "").strip()
            start_t = (q.get("start_time", [None])[0] or "").strip()
            end_t = (q.get("end_time", [None])[0] or "").strip()
            if vid:
                rows = [i for i in state[inf_k] if i["id_vehicule"] == vid]
            else:
                rows = list(state[inf_k])
            if req_date:
                rows = [
                    i for i in rows
                    if str(i.get("timestamp_infraction") or "")[:10] == req_date
                    or str(i.get("timestamp_reception") or "")[:10] == req_date
                ]
            if start_t or end_t:
                filtered_inf = []
                for i in rows:
                    raw_t = str(i.get("timestamp_infraction") or i.get("timestamp_reception") or "")
                    hhmm = raw_t[11:16] if len(raw_t) >= 16 else ""
                    if not hhmm:
                        continue
                    if start_t and hhmm < start_t:
                        continue
                    if end_t and hhmm > end_t:
                        continue
                    filtered_inf.append(i)
                rows = filtered_inf
            self._send_json(rows)
            return

        # 7. Statut du pont Wokwi & MQTT
        elif u.path == "/api/v1/simulation/frames":
            sync_from_neon_if_newer(min_interval_s=1.0)
            try:
                limit = max(1, min(100, int(q.get("limit", ["40"])[0])))
            except (TypeError, ValueError):
                limit = 40
            with sim_frames_lock:
                frames = list(sim_raw_frames[-limit:])
            frames.reverse()
            self._send_json({"frames": frames, "total": len(frames)})
            return

        elif u.path == "/api/v1/simulation/status":
            sync_from_neon_if_newer(min_interval_s=1.0)
            with bridge_lock:
                b_conn = bridge_connected
                b_connecting = bridge_connecting
                b_err = bridge_last_error
                b_attempt = bridge_last_attempt_at
            with mqtt_lock:
                m_conn = mqtt_connected
                m_err = mqtt_last_error
            pending_count = sum(1 for r in state["reset_requests"].values() if r.get("status") == "PENDING")
            status = {
                "connected": b_conn,
                "connecting": b_connecting,
                "last_error": b_err,
                "last_attempt_at": b_attempt,
                "mqtt_connected": m_conn,
                "mqtt_broker": f"{MQTT_BROKER}:{MQTT_PORT}",
                "mqtt_topic_prefix": MQTT_TOPIC_PREFIX,
                "mqtt_last_message_at": mqtt_last_message_at,
                "mqtt_last_error": m_err,
                "last_telemetry_at": last_telemetry_at,
                "active_vehicle": active_vehicle_id,
                "sim_vehicles_count": len(state["sim_vehicles"]),
                "pending_reset_requests": pending_count,
                "unpaired_devices": list(state["unpaired_devices"].values())
            }
            self._send_json(status)
            return

        # 8. Position reelle de l'ordinateur de l'utilisateur
        elif u.path == "/api/v1/system/location":
            ctx_mode = q.get("mode", ["prod"])[0]
            self._send_json(sim_host_location if ctx_mode == "sim" else host_location)
            return

        # Fichiers statiques (app.html, admin.html, JS, CSS...)
        super().do_GET()

class VigieThreadingHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def stop_server():
    """Arrete proprement le serveur HTTP et les connexions MQTT / Serie."""
    global _http_server
    _stop_event.set()
    with mqtt_lock:
        if mqtt_socket is not None:
            try:
                mqtt_socket.sendall(b"\xe0\x00")  # MQTT DISCONNECT
            except Exception:
                pass
            try:
                mqtt_socket.close()
            except Exception:
                pass
    with bridge_lock:
        if bridge_socket is not None:
            try:
                bridge_socket.close()
            except Exception:
                pass
    with neon_lock:
        _close_neon_connection()
    srv = _http_server
    _http_server = None
    if srv is not None:
        try:
            srv.shutdown()
        except Exception:
            pass
        try:
            srv.server_close()
        except Exception:
            pass


def start_server(host="0.0.0.0", port=None, block=True, ready_event=None):
    global PORT, _http_server
    _stop_event.clear()
    if port is not None:
        PORT = int(port)
    else:
        PORT = int(os.environ.get("PORT", PORT))

    load_dotenv_file(override=False)
    load_data()
    detect_host_location()
    t = threading.Thread(target=wokwi_serial_bridge_worker, daemon=True)
    t.start()
    t_mqtt = threading.Thread(target=mqtt_bridge_worker, daemon=True)
    t_mqtt.start()
    t_neon = threading.Thread(target=neon_sync_worker, daemon=True)
    t_neon.start()

    neon_lbl = (
        "ACTIF (PostgreSQL Neon SSL, sync 5s)"
        if _neon_is_enabled()
        else "Local JSON uniquement (DATABASE_URL non defini)"
    )

    smtp_info = get_smtp_config_summary()
    smtp_lbl = (
        f"ACTIF ({smtp_info['host']}:{smtp_info['port']}, source={smtp_info['source']})"
        if smtp_info["configured"]
        else "Non configure (validation par console / interface admin)"
    )

    server = VigieThreadingHTTPServer((host, PORT), VigieAPIHandler)
    PORT = server.server_address[1]
    _http_server = server

    print("=" * 75)
    print(f" SERVEUR VIGIE ACTIF SUR : http://127.0.0.1:{PORT}")
    print(f" -> Supervision en temps reel : http://127.0.0.1:{PORT}/app.html")
    print(f" -> Administration de flotte  : http://127.0.0.1:{PORT}/admin.html")
    print(f" -> Pont Serie RFC2217        : Port TCP {WOKWI_PORT}")
    print(f" -> Pont MQTT                 : {MQTT_BROKER}:{MQTT_PORT} ({MQTT_TOPIC_TELEMETRY_WILD})")
    print(f" -> Persistance Cloud Neon    : {neon_lbl}")
    print(f" -> Liaison SMTP              : {smtp_lbl}")
    print("=" * 75)

    if ready_event is not None:
        ready_event.set()

    if block:
        try:
            server.serve_forever()
        finally:
            stop_server()
    return server

if __name__ == "__main__":
    start_server()
