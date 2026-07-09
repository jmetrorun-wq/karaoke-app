'use strict';

const state = {
  jobId: null,
  semitones: [],
  transpose: 0,          // demi-ton actuellement sélectionné
  lyrics: [],             // [{time, text}, ...]
  lyricsLineEnds: [],      // fin estimée de chaque ligne (pour la surbrillance mot par mot)
  lyricsOffset: 0,         // secondes ajoutées au temps de lecture avant comparaison aux horodatages LRCLIB
  activeLyricIdx: -1,
  duration: 0,
  selectedVideo: null,    // {id, title, duration, ...} en attente de confirmation
};

// ── DOM ────────────────────────────────────────────────────────────
const screens = {
  search:  document.getElementById('screen-search'),
  confirm: document.getElementById('screen-confirm'),
  loading: document.getElementById('screen-loading'),
  player:  document.getElementById('screen-player'),
};
const inputSearch      = document.getElementById('input-search');
const btnSearch        = document.getElementById('btn-search');
const searchResults    = document.getElementById('search-results');
const confirmVideoTitle = document.getElementById('confirm-video-title');
const btnCancelConfirm = document.getElementById('btn-cancel-confirm');
const inputArtist    = document.getElementById('input-artist');
const inputTitle     = document.getElementById('input-title');
const btnStart       = document.getElementById('btn-start');
const loadingFill    = document.getElementById('loading-progress-fill');
const loadingLabel   = document.getElementById('loading-progress-label');
const loadingError   = document.getElementById('loading-error');
const btnBack        = document.getElementById('btn-back');
const btnTrDown      = document.getElementById('btn-tr-down');
const btnTrUp        = document.getElementById('btn-tr-up');
const trLabel        = document.getElementById('tr-label');
const lyricsView     = document.getElementById('lyrics-view');
const lyricsEmpty    = document.getElementById('lyrics-empty');
const syncRow        = document.getElementById('sync-row');
const syncLabel      = document.getElementById('sync-label');
const btnSyncMinus   = document.getElementById('btn-sync-minus');
const btnSyncPlus    = document.getElementById('btn-sync-plus');
const btnPlay        = document.getElementById('btn-play');
const seekBar        = document.getElementById('seek-bar');
const timeCurrent    = document.getElementById('time-current');
const timeTotal      = document.getElementById('time-total');
const audioEl        = document.getElementById('audio-player');

function showScreen(name) {
  for (const [k, el] of Object.entries(screens)) {
    el.classList.toggle('active', k === name);
  }
}

function fmtTime(s) {
  const sec = Math.floor(s);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

// ── Recherche ──────────────────────────────────────────────────────
async function runSearch() {
  const q = inputSearch.value.trim();
  if (!q) return;
  searchResults.innerHTML = '<li class="search-status">Recherche…</li>';
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    renderResults(data.results ?? []);
  } catch (err) {
    searchResults.innerHTML = '<li class="search-status">Erreur de recherche.</li>';
  }
}

function renderResults(results) {
  searchResults.innerHTML = '';
  if (!results.length) {
    searchResults.innerHTML = '<li class="search-status">Aucun résultat.</li>';
    return;
  }
  for (const video of results) {
    const li = document.createElement('li');
    li.className = 'search-result';
    const duration = video.duration ? fmtTime(video.duration) : '';
    li.innerHTML = `
      <img class="search-thumb" src="${video.thumbnail ?? ''}" alt="">
      <div class="search-info">
        <p class="search-title">${escapeHtml(video.title)}</p>
        <p class="search-meta">${escapeHtml(video.channel ?? '')}${duration ? ' · ' + duration : ''}</p>
      </div>
    `;
    li.addEventListener('click', () => selectVideo(video));
    searchResults.appendChild(li);
  }
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s ?? '';
  return div.innerHTML;
}

btnSearch.addEventListener('click', runSearch);
inputSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSearch();
});

// ── Confirmation (artiste/titre pour les paroles) ────────────────────
function guessArtistTitle(rawTitle) {
  // Best-effort : les titres karaoké sont formatés de façon très
  // hétérogène selon les chaînes ("KARAOKE ARTISTE - Titre",
  // "Karaoké Titre - Artiste *"...) — on nettoie juste les mots-clés
  // évidents et on découpe sur le tiret, l'utilisateur corrige si besoin.
  let cleaned = rawTitle.replace(/karaok[ée]|instrumental/gi, '').trim();
  cleaned = cleaned.replace(/^[-:*\s]+|[-:*\s]+$/g, '');
  const parts = cleaned.split(/\s*-\s*/);
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  }
  return { artist: '', title: cleaned };
}

function selectVideo(video) {
  state.selectedVideo = video;
  confirmVideoTitle.textContent = video.title;
  const guess = guessArtistTitle(video.title);
  inputArtist.value = guess.artist;
  inputTitle.value = guess.title;
  showScreen('confirm');
}

btnCancelConfirm.addEventListener('click', () => {
  state.selectedVideo = null;
  showScreen('search');
});

btnStart.addEventListener('click', async () => {
  if (!state.selectedVideo) return;
  loadingError.classList.add('hidden');
  loadingFill.style.width = '0%';
  loadingLabel.textContent = '0%';
  showScreen('loading');

  try {
    const res = await fetch('/api/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video_id: state.selectedVideo.id,
        artist: inputArtist.value.trim(),
        title: inputTitle.value.trim(),
        duration: state.selectedVideo.duration,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `Erreur ${res.status}`);
    state.jobId = data.job_id;
    pollStatus();
  } catch (err) {
    showLoadingError(err.message);
  }
});

function showLoadingError(message) {
  loadingError.textContent = message;
  loadingError.classList.remove('hidden');
}

function pollStatus() {
  setTimeout(async () => {
    try {
      const res = await fetch(`/api/process/status/${state.jobId}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `Erreur ${res.status}`);

      if (data.status === 'error') {
        showLoadingError(data.error ?? 'Erreur inconnue.');
        return;
      }
      loadingFill.style.width = `${data.progress ?? 0}%`;
      loadingLabel.textContent = `${data.progress ?? 0}%`;
      if (data.status === 'done') {
        state.semitones = data.semitones ?? [];
        state.lyrics = data.lyrics ?? [];
        startPlayer();
        return;
      }
      pollStatus();
    } catch (err) {
      showLoadingError(err.message);
    }
  }, 1500);
}

// ── Lecteur ────────────────────────────────────────────────────────
function startPlayer() {
  state.transpose = 0;
  state.activeLyricIdx = -1;
  trLabel.textContent = '±0';
  setLyricsOffset(0);
  renderLyrics();
  loadAudio(0.0, false);
  showScreen('player');
}

function audioUrl(semitone) {
  return `/api/process/audio/${state.jobId}/${semitone}`;
}

function loadAudio(atTime, wasPlaying) {
  audioEl.src = audioUrl(state.transpose);
  audioEl.currentTime = atTime;
  audioEl.preload = 'auto';
  if (wasPlaying) {
    audioEl.play().catch(() => {});
  }
}

function renderLyrics() {
  lyricsView.querySelectorAll('.lyrics-line').forEach(el => el.remove());
  lyricsEmpty.classList.toggle('hidden', state.lyrics.length > 0);
  syncRow.classList.toggle('hidden', state.lyrics.length === 0);

  // Fin estimée de chaque ligne (début de la suivante, ou +4s pour la
  // dernière) — sert à répartir la surbrillance mot par mot au sein
  // d'une ligne, LRCLIB ne fournissant que des horodatages par ligne.
  state.lyricsLineEnds = state.lyrics.map((line, idx) => {
    const next = state.lyrics[idx + 1];
    return next ? next.time : line.time + 4;
  });

  state.lyrics.forEach((line, idx) => {
    const p = document.createElement('p');
    p.className = 'lyrics-line';
    p.dataset.idx = idx;
    line.text.trim().split(/\s+/).forEach((word, wIdx, arr) => {
      const span = document.createElement('span');
      span.className = 'word';
      span.textContent = word + (wIdx < arr.length - 1 ? ' ' : '');
      p.appendChild(span);
    });
    p.addEventListener('click', () => {
      audioEl.currentTime = Math.max(0, line.time - state.lyricsOffset);
    });
    lyricsView.appendChild(p);
  });
}

function updateLyricsAt(time) {
  const lyrics = state.lyrics;
  if (!lyrics.length) return;
  const adjusted = time + state.lyricsOffset;

  let idx = -1;
  for (let i = 0; i < lyrics.length; i++) {
    if (lyrics[i].time <= adjusted) idx = i;
    else break;
  }

  if (idx !== state.activeLyricIdx) {
    const prevIdx = state.activeLyricIdx;
    state.activeLyricIdx = idx;
    lyricsView.querySelectorAll('.lyrics-line').forEach(el => {
      const lineIdx = Number(el.dataset.idx);
      const active = lineIdx === idx;
      el.classList.toggle('active', active);
      if (active) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      if (lineIdx === prevIdx) resetLineWords(el);
    });
  }

  updateWordHighlight(idx, adjusted);
}

function resetLineWords(el) {
  el.querySelectorAll('.word.sung').forEach(w => w.classList.remove('sung'));
}

function updateWordHighlight(idx, adjusted) {
  if (idx < 0) return;
  const line = state.lyrics[idx];
  const el = lyricsView.querySelector(`.lyrics-line[data-idx="${idx}"]`);
  if (!el) return;
  const words = el.querySelectorAll('.word');
  if (!words.length) return;

  const lineEnd = state.lyricsLineEnds[idx];
  const fraction = Math.max(0, Math.min(1, (adjusted - line.time) / Math.max(0.1, lineEnd - line.time)));
  const sungCount = Math.floor(fraction * words.length);
  words.forEach((w, i) => w.classList.toggle('sung', i < sungCount));
}

// ── Synchronisation manuelle des paroles ──────────────────────────────
function setLyricsOffset(v) {
  state.lyricsOffset = Math.round(v * 10) / 10;
  syncLabel.textContent = `${state.lyricsOffset >= 0 ? '+' : ''}${state.lyricsOffset.toFixed(1)}s`;
}

btnSyncMinus.addEventListener('click', () => setLyricsOffset(state.lyricsOffset - 0.5));
btnSyncPlus.addEventListener('click', () => setLyricsOffset(state.lyricsOffset + 0.5));

// ── Transposition ──────────────────────────────────────────────────
function setTranspose(n) {
  const min = Math.min(...state.semitones);
  const max = Math.max(...state.semitones);
  const clamped = Math.max(min, Math.min(max, n));
  if (clamped === state.transpose) return;
  const wasPlaying = !audioEl.paused;
  const at = audioEl.currentTime;
  state.transpose = clamped;
  trLabel.textContent = state.transpose >= 0 ? `+${state.transpose}` : `${state.transpose}`;
  loadAudio(at, wasPlaying);
}

btnTrDown.addEventListener('click', () => setTranspose(state.transpose - 1));
btnTrUp.addEventListener('click', () => setTranspose(state.transpose + 1));

// ── Lecture audio ──────────────────────────────────────────────────
btnPlay.addEventListener('click', () => {
  if (audioEl.paused) {
    audioEl.play().catch(() => {});
  } else {
    audioEl.pause();
  }
});

audioEl.addEventListener('play',  () => { btnPlay.textContent = '⏸'; startSyncLoop(); });
audioEl.addEventListener('pause', () => { btnPlay.textContent = '▶'; stopSyncLoop(); });
audioEl.addEventListener('ended', () => { btnPlay.textContent = '▶'; stopSyncLoop(); });
audioEl.addEventListener('loadedmetadata', () => {
  state.duration = audioEl.duration;
  seekBar.max = String(state.duration);
  timeTotal.textContent = fmtTime(state.duration);
});

let isSeeking = false;
seekBar.addEventListener('touchstart', () => { isSeeking = true; }, { passive: true });
seekBar.addEventListener('mousedown',  () => { isSeeking = true; });
seekBar.addEventListener('input', () => {
  timeCurrent.textContent = fmtTime(Number(seekBar.value));
});
seekBar.addEventListener('change', () => {
  audioEl.currentTime = Number(seekBar.value);
  isSeeking = false;
  updateLyricsAt(audioEl.currentTime);
});

// requestAnimationFrame plutôt que `timeupdate` (qui ne se déclenche que
// ~4x/seconde) pour un affichage des paroles synchronisé au plus juste.
let syncLoopId = null;

function syncLoop() {
  const t = audioEl.currentTime;
  if (!isSeeking) {
    seekBar.value = String(t);
    timeCurrent.textContent = fmtTime(t);
  }
  updateLyricsAt(t);
  syncLoopId = requestAnimationFrame(syncLoop);
}

function startSyncLoop() {
  if (syncLoopId === null) syncLoopId = requestAnimationFrame(syncLoop);
}

function stopSyncLoop() {
  if (syncLoopId !== null) {
    cancelAnimationFrame(syncLoopId);
    syncLoopId = null;
  }
  updateLyricsAt(audioEl.currentTime);
}

// ── Retour ─────────────────────────────────────────────────────────
btnBack.addEventListener('click', () => {
  audioEl.pause();
  audioEl.src = '';
  inputSearch.value = '';
  searchResults.innerHTML = '';
  state.selectedVideo = null;
  showScreen('search');
});

// ── Init ───────────────────────────────────────────────────────────
showScreen('search');
