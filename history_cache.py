"""Cache persistant des morceaux déjà traités, sur Google Cloud Storage.

Le disque local du conteneur Cloud Run est éphémère (perdu au
redémarrage / scale-à-zéro de l'instance), donc inutilisable comme
historique réel — d'où ce module. Un morceau déjà généré (vidéo muette
+ 5 tonalités mp3) est réutilisé tel quel au lieu d'être retéléchargé
et retraité (le gros du temps de traitement, cf. karaoke_processor).

Toute défaillance ici (bucket inaccessible, permissions manquantes,
réseau...) est avalée et journalisée plutôt que de faire planter le
traitement — ce cache est un gain de confort, pas une dépendance dure
de l'app.
"""
import json
import logging
import os
import threading
import time
from typing import Optional

from google.cloud import storage

logger = logging.getLogger(__name__)

BUCKET_NAME = os.environ.get('HISTORY_BUCKET', 'karatune-history-451325228498')
INDEX_BLOB = 'history.json'

# Borne le stockage : au-delà, les morceaux les moins récemment rejoués
# sont supprimés du bucket. ~25 morceaux (vidéo + 5 tonalités mp3
# chacun) représente typiquement quelques dizaines à ~100 Mo.
MAX_HISTORY = 25

_client: Optional[storage.Client] = None
_client_lock = threading.Lock()
_index_lock = threading.Lock()


def _client_singleton() -> storage.Client:
    global _client
    if _client is None:
        with _client_lock:
            if _client is None:
                _client = storage.Client()
    return _client


def _bucket():
    return _client_singleton().bucket(BUCKET_NAME)


def _video_prefix(video_id: str) -> str:
    return f'videos/{video_id}/'


def try_restore(video_id: str, semitones: list[int], output_dir: str, job_id: str) -> bool:
    """Si `video_id` est déjà en cache (vidéo + toutes les tonalités
    demandées), télécharge directement les fichiers traités dans
    `output_dir` sous les noms attendus par karaoke_processor et
    retourne True. Retourne False si absent du cache ou en cas
    d'erreur (le pipeline normal prend alors le relais)."""
    try:
        prefix = _video_prefix(video_id)
        existing = {b.name[len(prefix):]: b for b in _bucket().list_blobs(prefix=prefix)}
        needed = {'video.mp4'} | {f'audio_{s}.mp3' for s in semitones}
        if not needed.issubset(existing.keys()):
            return False

        existing['video.mp4'].download_to_filename(
            os.path.join(output_dir, f'karaoke_{job_id}_video.mp4'))
        for s in semitones:
            existing[f'audio_{s}.mp3'].download_to_filename(
                os.path.join(output_dir, f'karaoke_{job_id}_{s}.mp3'))
        return True
    except Exception:
        logger.exception('Restauration depuis le cache échouée pour %s', video_id)
        return False


def is_cached(video_id: str, semitones: list[int]) -> bool:
    """Vérification légère (sans téléchargement) utilisée par /api/process
    pour informer tout de suite le frontend que le chargement sera quasi
    instantané, sans attendre le premier passage dans _run_karaoke."""
    try:
        prefix = _video_prefix(video_id)
        existing = {b.name[len(prefix):] for b in _bucket().list_blobs(prefix=prefix)}
        needed = {'video.mp4'} | {f'audio_{s}.mp3' for s in semitones}
        return needed.issubset(existing)
    except Exception:
        logger.exception('Vérification du cache échouée pour %s', video_id)
        return False


def store_processed(video_id: str, semitones: list[int], output_dir: str, job_id: str) -> None:
    """Envoie les fichiers fraîchement traités vers le cache, pour
    réutilisation lors d'un futur visionnage du même `video_id`."""
    try:
        prefix = _video_prefix(video_id)
        bucket = _bucket()
        bucket.blob(prefix + 'video.mp4').upload_from_filename(
            os.path.join(output_dir, f'karaoke_{job_id}_video.mp4'))
        for s in semitones:
            bucket.blob(prefix + f'audio_{s}.mp3').upload_from_filename(
                os.path.join(output_dir, f'karaoke_{job_id}_{s}.mp3'))
    except Exception:
        logger.exception('Mise en cache échouée pour %s (non bloquant)', video_id)


def _delete_video_blobs(video_id: str) -> None:
    for b in _bucket().list_blobs(prefix=_video_prefix(video_id)):
        b.delete()


def load_index() -> list[dict]:
    blob = _bucket().blob(INDEX_BLOB)
    if not blob.exists():
        return []
    return json.loads(blob.download_as_text())


def save_index(entries: list[dict]) -> None:
    _bucket().blob(INDEX_BLOB).upload_from_string(
        json.dumps(entries), content_type='application/json')


def record_watch(video_id: str, meta: dict) -> None:
    """Ajoute/rafraîchit `video_id` en tête d'historique. Évince les
    morceaux les moins récemment rejoués au-delà de `MAX_HISTORY`
    (borne le stockage), en supprimant aussi leurs fichiers en cache."""
    try:
        with _index_lock:
            entries = load_index()
            entries = [e for e in entries if e['id'] != video_id]
            entries.append({
                'id': video_id,
                'title': meta.get('title', ''),
                'thumbnail': meta.get('thumbnail'),
                'channel': meta.get('channel'),
                'duration': meta.get('duration'),
                'last_watched': time.time(),
            })
            entries.sort(key=lambda e: e['last_watched'], reverse=True)
            evicted, entries = entries[MAX_HISTORY:], entries[:MAX_HISTORY]
            for e in evicted:
                _delete_video_blobs(e['id'])
            save_index(entries)
    except Exception:
        logger.exception("Mise à jour de l'historique échouée pour %s (non bloquant)", video_id)


def list_history() -> list[dict]:
    try:
        return load_index()
    except Exception:
        logger.exception("Lecture de l'historique échouée")
        return []
