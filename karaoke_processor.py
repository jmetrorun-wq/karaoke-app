"""Traitement karaoké : télécharge une vidéo karaoké Dailymotion (déjà
instrumentale — pas de démixage nécessaire), génère une version par
tonalité (librosa.effects.pitch_shift) et récupère les paroles
synchronisées (LRCLIB, https://lrclib.net — gratuit, sans clé).

Contrairement à la première version de ce projet (upload d'un fichier
audio original + demucs pour extraire l'instrumental), la source est
ici une vidéo déjà en version karaoké : demucs — l'étape la plus lente
du traitement — n'est plus nécessaire.
"""
import concurrent.futures
import multiprocessing
import os
import re
import subprocess
import threading
import uuid
from typing import Callable, Optional

import requests
import soundfile as sf

import dailymotion_source
import history_cache

# Plage de tonalités générées, en demi-tons relatifs à l'original.
SEMITONES = list(range(-4, 3))  # -4 à +2 inclus

# Nombre de tonalités traitées en parallèle (multiprocessing, pas
# threading — librosa.effects.pitch_shift est CPU-bound et ne relâche
# pas le GIL). Calé sur les 2 vCPU de l'instance Cloud Run (cf. le
# `--cpu 2` du déploiement) : au-delà, les processus se contenteraient
# de se disputer les mêmes cœurs sans accélérer le traitement, pour un
# coût mémoire (chaque worker garde sa propre copie de l'audio décodé).
_PITCH_SHIFT_WORKERS = 2

# Historique des essais (2026-09-15), tous testés en conditions réelles
# sur Cloud Run :
# - `spawn` (réimporte tout l'interpréteur par worker) : dépasse la
#   limite mémoire de 4Gi au 1er job réel, conteneur tué (signal 9).
# - `fork` (défaut sous Linux, partage la mémoire du parent par
#   copie-sur-écriture) : même symptôme, mais pire — la mémoire d'un
#   worker *grossit à chaque tonalité qu'il enchaîne* (fragmentation/
#   buffers STFT non rendus à l'OS par librosa/numpy), au point de
#   dépasser 8Gi sur un 2e run avec la même charge de travail. `fork`
#   est incompatible avec `max_tasks_per_child` (lève `ValueError`),
#   qui est justement le mécanisme prévu pour ça (recycler le worker
#   après chaque tâche).
# - `forkserver` retenu à la place : un unique process serveur, lancé
#   une fois, sert de point de fork pour chaque worker — aussi léger que
#   `fork` (pas de réimport complet comme `spawn`), mais compatible
#   `max_tasks_per_child=1` ci-dessous, qui referke un worker neuf à
#   chaque tonalité et élimine l'accumulation observée avec `fork`.
_MP_CONTEXT = multiprocessing.get_context('forkserver')

LRCLIB_URL = 'https://lrclib.net/api/search'

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
_running = threading.Lock()  # un seul job à la fois (budget RAM)


def start_job(video_id: str, output_dir: str, meta: Optional[dict] = None) -> str:
    """Démarre le traitement karaoké en tâche de fond, retourne un
    job_id. Lève RuntimeError si un job tourne déjà. `meta`
    (title/thumbnail/channel/duration, tels que renvoyés par
    dailymotion_source.search) sert à alimenter l'historique."""
    if not _running.acquire(blocking=False):
        raise RuntimeError(
            'Un traitement est déjà en cours, réessaie dans quelques instants.'
        )

    job_id = uuid.uuid4().hex
    with _jobs_lock:
        _jobs[job_id] = {'status': 'running', 'progress': 0, 'error': None}

    def run() -> None:
        try:
            _run_karaoke(video_id, output_dir, job_id, meta or {},
                         on_progress=lambda p: _set_progress(job_id, p))
            with _jobs_lock:
                _jobs[job_id]['status'] = 'done'
                _jobs[job_id]['progress'] = 100
        except Exception as exc:
            with _jobs_lock:
                _jobs[job_id]['status'] = 'error'
                _jobs[job_id]['error'] = str(exc)
        finally:
            _running.release()

    threading.Thread(target=run, daemon=True).start()
    return job_id


def get_status(job_id: str) -> Optional[dict]:
    with _jobs_lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None


def _set_progress(job_id: str, progress: int) -> None:
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id]['progress'] = progress


# Non utilisées depuis le passage à l'affichage vidéo (2026-07-09) : le
# texte karaoké incrusté dans la vidéo Dailymotion, déjà synchronisé par
# construction, remplace les paroles LRCLIB recalées après coup.
# Conservées volontairement (pas supprimées) — piste à raffiner plus
# tard si besoin, cf. mémoire de session.
def _fetch_lyrics(artist: str, title: str, video_duration: Optional[float] = None) -> list[dict]:
    """Interroge LRCLIB pour les paroles synchronisées. Retourne une
    liste vide si rien n'est trouvé ou en cas d'erreur réseau — l'appli
    doit fonctionner sans paroles plutôt que bloquer le traitement.

    LRCLIB cale ses horodatages sur l'enregistrement studio original,
    qui peut avoir une durée très différente de la vidéo karaoké
    Dailymotion choisie (tempo, intro, version live...). Quand on
    connaît la durée de la vidéo, on choisit parmi les résultats celui
    dont la durée est la plus proche, PUIS on redimensionne linéairement
    tous les horodatages selon le ratio des deux durées — corrige le
    décalage résiduel même une fois la meilleure version choisie (utile
    si aucun résultat LRCLIB ne correspond exactement). Ne garantit rien
    dans l'absolu (l'utilisateur peut encore ajuster manuellement côté
    lecteur), et le redimensionnement est borné pour ne pas s'appliquer
    si l'écart est trop grand pour être une simple différence de tempo
    (probablement une version structurellement différente, où étirer
    linéairement ferait plus de mal que de bien)."""
    if not artist or not title:
        return []
    try:
        resp = requests.get(
            LRCLIB_URL,
            params={'artist_name': artist, 'track_name': title},
            timeout=10,
        )
        resp.raise_for_status()
        results = resp.json()
    except (requests.RequestException, ValueError):
        return []

    synced_results = [r for r in results if r.get('syncedLyrics')]
    if not synced_results:
        return []

    if video_duration:
        best = min(
            synced_results,
            key=lambda r: abs((r.get('duration') or 0) - video_duration),
        )
    else:
        best = synced_results[0]

    lines = _parse_lrc(best['syncedLyrics'])

    lrc_duration = best.get('duration')
    if video_duration and lrc_duration:
        scale = video_duration / lrc_duration
        if _SCALE_MIN <= scale <= _SCALE_MAX:
            for line in lines:
                line['time'] = round(line['time'] * scale, 3)

    return lines


# Bornes du redimensionnement linéaire des horodatages (cf. _fetch_lyrics) :
# au-delà, l'écart de durée est probablement structurel (medley, mauvais
# résultat de recherche...) et pas une simple différence de tempo/coupe —
# étirer linéairement dégraderait plutôt qu'améliorer le calage.
_SCALE_MIN = 0.7
_SCALE_MAX = 1.3


_LRC_LINE_RE = re.compile(r'\[(\d+):(\d+(?:\.\d+)?)\](.*)')


def _parse_lrc(synced_lyrics: str) -> list[dict]:
    """Parse le format LRC (`[mm:ss.xx] texte`) en liste {time, text}."""
    lines = []
    for raw_line in synced_lyrics.splitlines():
        m = _LRC_LINE_RE.match(raw_line)
        if not m:
            continue
        minutes, seconds, text = m.groups()
        time_s = int(minutes) * 60 + float(seconds)
        text = text.strip()
        if text:
            lines.append({'time': round(time_s, 3), 'text': text})
    return lines


def _shift_and_encode(y, sr: int, semitone: int, output_dir: str, job_id: str) -> int:
    """Génère la version audio d'un demi-ton donné (wav temporaire puis
    mp3) — exécuté dans un processus worker séparé par `_run_karaoke`,
    donc doit rester importable/picklable au niveau module (pas de
    closure) et se débrouiller seul pour ses imports lourds."""
    import librosa

    shifted = y if semitone == 0 else librosa.effects.pitch_shift(y, sr=sr, n_steps=semitone)
    wav_path = os.path.join(output_dir, f'_tmp_{job_id}_{semitone}.wav')
    sf.write(wav_path, shifted.T if shifted.ndim > 1 else shifted, sr)

    mp3_path = os.path.join(output_dir, f'karaoke_{job_id}_{semitone}.mp3')
    result = subprocess.run(
        ['ffmpeg', '-y', '-i', wav_path, '-codec:a', 'libmp3lame', '-b:a', '192k', mp3_path],
        capture_output=True, timeout=120,
    )
    os.unlink(wav_path)
    if result.returncode != 0:
        raise RuntimeError(
            f'Conversion mp3 échouée (demi-ton {semitone}) : '
            f'{result.stderr.decode(errors="replace")[-300:]}'
        )
    return semitone


def _run_karaoke(
    video_id: str,
    output_dir: str,
    job_id: str,
    meta: dict,
    on_progress: Callable[[int], None],
) -> None:
    """Orchestre : téléchargement de la vidéo Dailymotion (0-25%),
    extraction d'une version muette pour l'affichage et de l'audio pour
    le pitch-shift (25-40%), puis une version audio par demi-ton de
    `SEMITONES` (40-100%), convertie en mp3.

    La vidéo (texte karaoké incrusté, déjà synchronisé par construction
    avec son audio d'origine) est servie muette au frontend, qui la
    rejoue en même temps que l'audio pitch-shifté — cf.
    static/app.js (videoEl gardé en phase avec audioEl).

    Si `video_id` a déjà été traité par le passé, les fichiers sont
    restaurés depuis le cache persistant (history_cache, Google Cloud
    Storage) au lieu de retélécharger/retraiter — évite l'essentiel du
    temps de traitement (~1-2 min) sur un morceau déjà rejoué."""
    if history_cache.try_restore(video_id, SEMITONES, output_dir, job_id):
        on_progress(100)
        history_cache.record_watch(video_id, meta)
        return

    video_path = dailymotion_source.download_video(
        video_id, os.path.join(output_dir, f'_dl_{job_id}')
    )
    on_progress(25)

    muted_video_path = os.path.join(output_dir, f'karaoke_{job_id}_video.mp4')
    result = subprocess.run(
        ['ffmpeg', '-y', '-i', video_path, '-an', '-c:v', 'copy', muted_video_path],
        capture_output=True, timeout=60,
    )
    if result.returncode != 0:
        os.unlink(video_path)
        raise RuntimeError(
            f"Extraction de la vidéo muette échouée : "
            f"{result.stderr.decode(errors='replace')[-300:]}"
        )

    audio_path = os.path.join(output_dir, f'_dl_{job_id}.wav')
    result = subprocess.run(
        ['ffmpeg', '-y', '-i', video_path, '-vn', audio_path],
        capture_output=True, timeout=60,
    )
    os.unlink(video_path)
    if result.returncode != 0:
        raise RuntimeError(
            f"Extraction audio échouée : {result.stderr.decode(errors='replace')[-300:]}"
        )
    on_progress(40)

    # librosa importé ici seulement (pas au niveau module) — cohérent
    # avec le principe déjà appliqué dans ce projet et ChordSplit : ne
    # charger les paquets audio lourds que quand on en a besoin.
    import librosa

    y, sr = librosa.load(audio_path, sr=None, mono=False)
    os.unlink(audio_path)

    n = len(SEMITONES)
    done = 0
    # `max_tasks_per_child=1` : chaque worker est reforké à neuf pour
    # chaque tonalité au lieu d'enchaîner plusieurs pitch-shifts dans le
    # même processus. Sans ça, testé en prod (2026-09-15) : la mémoire du
    # worker grossit à chaque tonalité traitée (fragmentation/buffers
    # STFT non rendus à l'OS) au lieu de rester stable — observé
    # dépassant même 8Gi sur un run, alors qu'un worker frais pour une
    # seule tonalité ne consomme qu'une fraction de ça.
    with concurrent.futures.ProcessPoolExecutor(
        max_workers=_PITCH_SHIFT_WORKERS, mp_context=_MP_CONTEXT, max_tasks_per_child=1
    ) as pool:
        futures = [
            pool.submit(_shift_and_encode, y, sr, semitone, output_dir, job_id)
            for semitone in SEMITONES
        ]
        for future in concurrent.futures.as_completed(futures):
            future.result()  # relève l'exception d'un worker, le cas échéant
            done += 1
            on_progress(40 + round(done / n * 60))

    history_cache.store_processed(video_id, SEMITONES, output_dir, job_id)
    history_cache.record_watch(video_id, meta)
