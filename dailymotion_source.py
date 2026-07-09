"""Recherche et téléchargement de vidéos karaoké depuis Dailymotion.

API de recherche publique (https://api.dailymotion.com/videos), pas de
clé requise. Le téléchargement passe par yt-dlp, invoqué comme
sous-processus via `-m yt_dlp` (même motif que demucs ailleurs dans ce
projet) plutôt que d'appeler un binaire `yt-dlp` qui pourrait ne pas
être sur le PATH du conteneur.
"""
import glob
import subprocess
import sys
import time

import requests

SEARCH_URL = 'https://api.dailymotion.com/videos'

_DOWNLOAD_ATTEMPTS = 3
_RETRY_DELAY_S = 3


def search(query: str, limit: int = 15) -> list[dict]:
    """Cherche des vidéos karaoké sur Dailymotion. Retourne une liste
    vide en cas d'erreur réseau plutôt que de faire planter la requête."""
    try:
        resp = requests.get(
            SEARCH_URL,
            params={
                'search': f'{query} karaoke',
                'fields': 'id,title,duration,thumbnail_url,owner.screenname',
                'limit': limit,
            },
            timeout=10,
        )
        resp.raise_for_status()
        data = resp.json()
    except (requests.RequestException, ValueError):
        return []

    return [
        {
            'id': item['id'],
            'title': item['title'],
            'duration': item.get('duration'),
            'thumbnail': item.get('thumbnail_url'),
            'channel': item.get('owner.screenname'),
        }
        for item in data.get('list', [])
    ]


def download_video(video_id: str, output_path_noext: str) -> str:
    """Télécharge la vidéo Dailymotion `video_id` (image + son), sans
    extraction ni conversion. Retourne le chemin du fichier produit.

    Contrairement à l'ancienne approche (audio seul + paroles LRCLIB
    recalées après coup), on garde ici la vidéo complète : son image
    sert de source d'affichage (texte karaoké incrusté, déjà
    synchronisé par construction avec l'audio d'origine) tandis que
    l'audio en est extrait à part pour le pitch-shift — cf.
    karaoke_processor._run_karaoke.

    Dailymotion renvoie parfois une 403 sur le m3u8 de façon
    intermittente (constaté en test : même vidéo, échoue puis repasse
    quelques minutes après) — pas un blocage systématique par vidéo
    comme YouTube, donc une simple relance suffit à absorber ces ratés."""
    last_error = ''
    for attempt in range(1, _DOWNLOAD_ATTEMPTS + 1):
        result = subprocess.run(
            [
                sys.executable, '-m', 'yt_dlp',
                '-f', 'hls-380/hls-480/best',
                '-o', output_path_noext + '.%(ext)s',
                f'https://www.dailymotion.com/video/{video_id}',
            ],
            capture_output=True, text=True, timeout=180,
        )
        if result.returncode == 0:
            matches = glob.glob(output_path_noext + '.*')
            if matches:
                return matches[0]
            last_error = 'Téléchargement réussi mais fichier introuvable.'
        else:
            last_error = result.stderr[-300:]
        if attempt < _DOWNLOAD_ATTEMPTS:
            time.sleep(_RETRY_DELAY_S)

    raise RuntimeError(f'Téléchargement échoué après {_DOWNLOAD_ATTEMPTS} tentatives : {last_error}')
