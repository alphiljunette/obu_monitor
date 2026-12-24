# Vigie — plateforme de supervision de flotte

Deux écrans pour les opérateurs : **Supervision** (carte en direct, vitesses CAN / GNSS, alerte) et **Traçabilité** (trajet d'une date, infractions, latence).
Un écran **Administration** (`admin.html`, réservé au rôle `admin`) : utilisateurs, véhicules et clés de boîtier, paramètres.

## Lancer la plateforme avec Wokwi

Le serveur Python Vigie sert l'interface et l'API REST sur le port **8000**. Il se connecte au port série RFC2217 **4000** défini dans `wokwi.toml`. Les télémétries JSON sont intégrées dans la carte et l'historique, avec un rafraîchissement navigateur toutes les 2 secondes. La route `POST /api/v1/control` renvoie les commandes du navigateur au firmware par ce même port série.

1. Dans le projet ESP32, reconstruisez le firmware après modification de `sketch.ino` avec PlatformIO.
2. Démarrez la simulation Wokwi dans VS Code et laissez l'onglet de simulation visible. Vérifiez que le port RFC2217 4000 est défini dans `wokwi.toml`.
3. Dans ce dossier, installez la dépendance : `python -m pip install -r requirements.txt`.
4. Lancez `lancer_plateforme.bat` (ou `python server.py`) et ouvrez `http://localhost:8000/login.html`.
5. Connectez-vous avec **admin / admin123**. Le bandeau « Simulation Wokwi » permet de régler la vitesse, simuler une coupure/rétablissement réseau, ou rendre le contrôle aux composants du circuit.

Le contrôle de vitesse est un forçage de démonstration (0–130 km/h) qui remplace la valeur du potentiomètre simulé. La commande réseau remplace l'interrupteur du schéma jusqu'à la commande « Reprendre les commandes du circuit ».

État de liaison consultable sur `GET /api/v1/simulation/status`. Si le serveur a démarré avant Wokwi, le pont réessaie automatiquement.

## Passer de la démo à votre API
Dans `assets/js/config.js` : `MOCK: false` et `API_BASE` = adresse de votre serveur.
Le reste du code ne change pas : `assets/js/api.js` contient les deux versions (simulée et réelle).

## Contrat d'API attendu (JSON, en-tête `Authorization: Bearer <token>`)

**Boîtier -> serveur**

    POST /api/v1/telemetry
    { "id_vehicule": "BUS_01",
      "timestamp_capture": "2026-09-21T08:13:00Z",
      "latitude": -12.2742, "longitude": 49.2901,
      "vitesse_can": 72.4, "vitesse_gnss": 71.0,
      "differe": false }

Le boîtier s'authentifie avec la clé de son véhicule : en-tête `X-API-Key: <clé>` (à vérifier côté serveur).
Le serveur ajoute `timestamp_reception` à l'arrivée. La latence = `timestamp_reception - timestamp_capture`
(l'heure du boîtier doit donc être synchronisée : NTP sur ESP32/Wokwi, ou heure GNSS).
Une infraction stockée hors réseau puis renvoyée garde son `timestamp_capture` d'origine et `differe: true`.

**Interface -> serveur**

| Route | Réponse |
|---|---|
| `POST /api/v1/auth/login` `{username, password}` | `{token, user:{username}}` |
| `POST /api/v1/auth/forgot-password` `{username}` | `{message}` |
| `POST /api/v1/auth/reset-password` `{token, password}` | `{message}` |
| `GET /api/v1/vehicles` | `[{id_vehicule, nom, plaque, conducteur, vitesse_max_kmh}]` (`vitesse_max_kmh` nul = limite par défaut) |
| `GET /api/v1/vehicles/live` | dernière position de chaque véhicule : `id_vehicule, nom, plaque, vitesse_max_kmh, latitude, longitude, vitesse_can, vitesse_gnss, timestamp_reception` (+ `alerte_depuis` facultatif : début de l'excès en cours) |
| `GET /api/v1/vehicles/{id}/track?date=YYYY-MM-DD` | points : `timestamp_capture, latitude, longitude, vitesse_can, vitesse_gnss` |
| `GET /api/v1/infractions?vehicle_id=..&date=YYYY-MM-DD` | `id, id_vehicule, timestamp_infraction, timestamp_reception, vitesse_can, limite, latitude, longitude, differe` (`latence_ms` facultatif, calculé sinon) |

**Administration** (le serveur doit refuser ces routes aux non-administrateurs, avec `403`)

| Route | Corps / réponse |
|---|---|
| `GET /api/v1/admin/users` | `[{id, username, email, role, actif}]`, `role` = `admin` ou `operateur` |
| `POST /api/v1/admin/users` | `{username, email, password, role}` |
| `PATCH /api/v1/admin/users/{id}` | `{role?, actif?}` ; refuser de retirer le dernier administrateur actif (`409`) |
| `DELETE /api/v1/admin/users/{id}` | |
| `POST /api/v1/admin/vehicles` | `{id_vehicule, nom, plaque, conducteur, vitesse_max_kmh}` -> même objet + `cle_api` (clé montrée une seule fois) |
| `PATCH /api/v1/admin/vehicles/{id}` | `{nom, plaque, conducteur, vitesse_max_kmh}` |
| `DELETE /api/v1/admin/vehicles/{id}` | |
| `POST /api/v1/admin/vehicles/{id}/regenerate-key` | `{cle_api}` |
| `GET` / `PUT /api/v1/settings` | `{limite_vitesse_kmh, tolerance_kmh, vitesse_reference ("can"\|"gnss"), actualisation_s, hors_ligne_apres_s}` ; le `GET` doit être lisible par tous les utilisateurs connectés |

Il n'y a pas d'inscription libre : les comptes sont créés uniquement par un administrateur.
L'alerte se déclenche quand la vitesse de référence dépasse `vitesse_max_kmh` du véhicule (ou la limite par défaut) + `tolerance_kmh`.
Le login doit renvoyer `user.role` : c'est lui qui affiche le lien « Administration ».

Les erreurs renvoient `{message}` avec le code HTTP approprié (`401` renvoie à la page de connexion).
La limite de vitesse et la vitesse de référence (CAN ou GNSS) se règlent dans `config.js`.
