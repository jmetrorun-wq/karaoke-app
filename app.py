"""Backend Flask pour l'app karaoké à tonalité modifiable."""
import os
import tempfile
import threading
import time

from flask import Flask, jsonify, request, send_file, render_template

import dailymotion_source
import karaoke_processor

app = Flask(__name__, static_folder='static', template_folder='templates')

OUTPUT_DIR = os.path.join(tempfile.gettempdir(), 'karaoke')
os.makedirs(OUTPUT_DIR, exist_ok=True)


def _cleanup_old_files():
    while True:
        time.sleep(3600)
        now = time.time()
        for fname in os.listdir(OUTPUT_DIR):
            fpath = os.path.join(OUTPUT_DIR, fname)
            try:
                if os.path.getmtime(fpath) < now - 3600:
                    os.unlink(fpath)
            except OSError:
                pass


threading.Thread(target=_cleanup_old_files, daemon=True).start()


@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/search')
def search():
    query = (request.args.get('q') or '').strip()
    if not query:
        return jsonify({'results': []})
    return jsonify({'results': dailymotion_source.search(query)})


@app.route('/api/process', methods=['POST'])
def process():
    data = request.get_json(silent=True) or {}
    video_id = (data.get('video_id') or '').strip()
    artist = (data.get('artist') or '').strip()
    title = (data.get('title') or '').strip()
    try:
        video_duration = float(data.get('duration'))
    except (TypeError, ValueError):
        video_duration = None

    if not video_id:
        return jsonify({'error': 'Aucune vidéo sélectionnée.'}), 400

    try:
        job_id = karaoke_processor.start_job(video_id, artist, title, video_duration, OUTPUT_DIR)
    except RuntimeError as exc:
        return jsonify({'error': str(exc)}), 409

    return jsonify({'job_id': job_id})


@app.route('/api/process/status/<job_id>')
def process_status(job_id):
    job = karaoke_processor.get_status(job_id)
    if not job:
        return jsonify({'error': 'Job introuvable.'}), 404

    out = {'status': job['status'], 'progress': job['progress']}
    if job['status'] == 'error':
        out['error'] = job['error']
    if job['status'] == 'done':
        out['semitones'] = karaoke_processor.SEMITONES
        out['lyrics'] = job.get('lyrics', [])
    return jsonify(out)


@app.route('/api/process/audio/<job_id>/<semitone>')
def process_audio(job_id, semitone):
    # Flask's <int:...> converter ne matche pas les nombres négatifs
    # (regex \d+) — on parse à la main, indispensable pour les demi-tons
    # négatifs (-6 à -1).
    try:
        semitone = int(semitone)
    except ValueError:
        return 'Tonalité invalide', 404
    if semitone not in karaoke_processor.SEMITONES:
        return 'Tonalité invalide', 404
    filepath = os.path.join(OUTPUT_DIR, f'karaoke_{job_id}_{semitone}.mp3')
    if not os.path.exists(filepath):
        return 'Fichier introuvable', 404
    return send_file(filepath, conditional=True)


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5002))
    app.run(host='0.0.0.0', port=port, debug=False)
