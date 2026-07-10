'use strict';

const state = {
  jobId: null,
  semitones: [],
  transpose: 0,          // demi-ton actuellement sélectionné
  duration: 0,
  selectedVideo: null,    // {id, title, duration, ...} en attente de confirmation
  historyIds: new Set(),  // video_id déjà en cache (badge ⚡ dans les résultats de recherche)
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
const historySection   = document.getElementById('history-section');
const historyList      = document.getElementById('history-list');
const confirmThumb      = document.getElementById('confirm-thumb');
const confirmVideoTitle = document.getElementById('confirm-video-title');
const confirmVideoMeta  = document.getElementById('confirm-video-meta');
const confirmCacheHint  = document.getElementById('confirm-cache-hint');
const btnCancelConfirm = document.getElementById('btn-cancel-confirm');
const btnStart       = document.getElementById('btn-start');
const loadingThumb    = document.getElementById('loading-thumb');
const loadingVideoTitle = document.getElementById('loading-video-title');
const loadingTitleEl  = document.getElementById('loading-title');
const loadingSubEl    = document.getElementById('loading-sub');
const loadingFill    = document.getElementById('loading-progress-fill');
const loadingLabel   = document.getElementById('loading-progress-label');
const loadingError   = document.getElementById('loading-error');
const playerTitle     = document.getElementById('player-title');
const btnBack        = document.getElementById('btn-back');
const btnTrDown      = document.getElementById('btn-tr-down');
const btnTrUp        = document.getElementById('btn-tr-up');
const trLabel        = document.getElementById('tr-label');
const btnPlay        = document.getElementById('btn-play');
const seekBar        = document.getElementById('seek-bar');
const timeCurrent    = document.getElementById('time-current');
const timeTotal      = document.getElementById('time-total');
const audioEl        = document.getElementById('audio-player');
const videoEl        = document.getElementById('video-player');

function showScreen(name) {
  for (const [k, el] of Object.entries(screens)) {
    el.classList.toggle('active', k === name);
  }
  updateOrientation();
}

function fmtTime(s) {
  const sec = Math.floor(s);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

// ── Recherche ──────────────────────────────────────────────────────
async function runSearch() {
  const q = inputSearch.value.trim();
  if (!q) return;
  historySection.classList.add('hidden');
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
    searchResults.appendChild(buildVideoListItem(video));
  }
}

function buildVideoListItem(video) {
  const li = document.createElement('li');
  li.className = 'search-result';
  const duration = video.duration ? fmtTime(video.duration) : '';
  const cached = state.historyIds.has(video.id) ? '<span class="cache-badge" title="Déjà en cache, chargement rapide">⚡</span>' : '';
  const thumbImg = video.thumbnail
    ? `<img class="media-thumb" src="${escapeHtml(video.thumbnail)}" alt="" onerror="this.remove()">`
    : '';
  li.innerHTML = `
    <div class="media-thumb-wrap media-thumb-wrap-sm">
      <div class="media-thumb-fallback">🎤</div>
      ${thumbImg}
    </div>
    <div class="search-info">
      <p class="search-title">${escapeHtml(video.title)}${cached}</p>
      <p class="search-meta">${escapeHtml(video.channel ?? '')}${duration ? ' · ' + duration : ''}</p>
    </div>
  `;
  li.addEventListener('click', () => selectVideo(video));
  return li;
}

// ── Historique ─────────────────────────────────────────────────────
// Morceaux déjà traités par le passé (cache persistant côté serveur,
// cf. history_cache.py) : les rejouer saute le téléchargement/traitement
// (~1-2 min) au profit d'une copie quasi instantanée depuis le cache.
async function renderHistory() {
  try {
    const res = await fetch('/api/history');
    const data = await res.json();
    const items = data.history ?? [];
    state.historyIds = new Set(items.map((h) => h.id));

    historyList.innerHTML = '';
    for (const video of items) {
      historyList.appendChild(buildVideoListItem(video));
    }
    const showHistory = items.length > 0 && searchResults.children.length === 0;
    historySection.classList.toggle('hidden', !showHistory);
  } catch (err) {
    // Historique indisponible (bucket inaccessible, etc.) : dégrade
    // silencieusement, la recherche reste utilisable sans lui.
    historySection.classList.add('hidden');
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

// ── Confirmation ───────────────────────────────────────────────────
function selectVideo(video) {
  state.selectedVideo = video;
  confirmThumb.src = video.thumbnail ?? '';
  confirmThumb.style.display = video.thumbnail ? '' : 'none';
  confirmVideoTitle.textContent = video.title;
  const duration = video.duration ? fmtTime(video.duration) : '';
  confirmVideoMeta.textContent = [video.channel, duration].filter(Boolean).join(' · ');
  confirmCacheHint.classList.toggle('hidden', !state.historyIds.has(video.id));
  showScreen('confirm');
}

btnCancelConfirm.addEventListener('click', () => {
  state.selectedVideo = null;
  showScreen('search');
});

confirmThumb.addEventListener('error', () => { confirmThumb.style.display = 'none'; });
loadingThumb.addEventListener('error', () => { loadingThumb.style.display = 'none'; });

btnStart.addEventListener('click', async () => {
  if (!state.selectedVideo) return;
  const video = state.selectedVideo;
  loadingError.classList.add('hidden');
  loadingFill.style.width = '0%';
  loadingLabel.textContent = '0%';
  loadingThumb.src = video.thumbnail ?? '';
  loadingThumb.style.display = video.thumbnail ? '' : 'none';
  loadingVideoTitle.textContent = video.title;
  setLoadingCopy(state.historyIds.has(video.id));
  showScreen('loading');

  try {
    const res = await fetch('/api/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video_id: video.id,
        title: video.title,
        thumbnail: video.thumbnail,
        channel: video.channel,
        duration: video.duration,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `Erreur ${res.status}`);
    state.jobId = data.job_id;
    setLoadingCopy(data.cached);
    pollStatus();
  } catch (err) {
    showLoadingError(err.message);
  }
});

function setLoadingCopy(cached) {
  if (cached) {
    loadingTitleEl.textContent = 'Chargement depuis l’historique…';
    loadingSubEl.textContent = '⚡ Déjà traité, quasi instantané';
  } else {
    loadingTitleEl.textContent = 'Traitement en cours…';
    loadingSubEl.textContent = 'Téléchargement + génération des tonalités (environ 1 à 2 minutes)';
  }
}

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
// La vidéo Dailymotion (texte karaoké incrusté à l'image, déjà
// synchronisé par construction avec son audio d'origine) est rejouée
// muette en même temps que l'audio pitch-shifté : elle sert d'affichage
// de paroles sans jamais avoir besoin d'horodatages séparés à recaler.
function startPlayer() {
  state.transpose = 0;
  trLabel.textContent = '±0';
  playerTitle.textContent = state.selectedVideo?.title ?? '';
  loadVideo();
  loadAudio(0.0, false);
  showScreen('player');
}

function audioUrl(semitone) {
  return `/api/process/audio/${state.jobId}/${semitone}`;
}

function videoUrl() {
  return `/api/process/video/${state.jobId}`;
}

function loadAudio(atTime, wasPlaying) {
  audioEl.src = audioUrl(state.transpose);
  audioEl.currentTime = atTime;
  audioEl.preload = 'auto';
  if (wasPlaying) {
    audioEl.play().catch(() => {});
  }
}

function loadVideo() {
  // src fixé une seule fois : contrairement à l'audio, la vidéo ne
  // change jamais avec la transposition (seule sa position est recalée).
  videoEl.src = videoUrl();
  videoEl.muted = true;
  videoEl.currentTime = 0;
}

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
  videoEl.currentTime = at;
  if (wasPlaying) videoEl.play().catch(() => {});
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

audioEl.addEventListener('play',  () => { btnPlay.textContent = '⏸'; videoEl.play().catch(() => {}); startSyncLoop(); });
audioEl.addEventListener('pause', () => { btnPlay.textContent = '▶'; videoEl.pause(); stopSyncLoop(); });
audioEl.addEventListener('ended', () => { btnPlay.textContent = '▶'; videoEl.pause(); stopSyncLoop(); });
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
  const t = Number(seekBar.value);
  audioEl.currentTime = t;
  videoEl.currentTime = t;
  isSeeking = false;
});

// requestAnimationFrame plutôt que `timeupdate` (qui ne se déclenche que
// ~4x/seconde) : l'audio (transposable, source de vérité de la lecture)
// et la vidéo (fixe, texte karaoké incrusté) sont deux éléments média
// distincts qui dérivent l'un de l'autre au fil de la lecture native du
// navigateur — on les recale dès qu'ils s'écartent de plus de 150ms,
// sans les réassigner à chaque frame pour éviter les à-coups d'image.
let syncLoopId = null;

function syncLoop() {
  const t = audioEl.currentTime;
  if (!isSeeking) {
    seekBar.value = String(t);
    timeCurrent.textContent = fmtTime(t);
  }
  if (Math.abs(videoEl.currentTime - t) > 0.15) {
    videoEl.currentTime = t;
  }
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
}

// ── Plein écran en paysage ───────────────────────────────────────────
// Pas d'API Fullscreen native : sur iOS Safari elle n'existe que pour
// un <video> seul (webkitEnterFullscreen), ce qui donnerait ses propres
// contrôles natifs à la vidéo muette et désynchroniserait l'audio
// transposé. On simule le plein écran en CSS à la place — suffisant en
// usage réel (PWA installée = pas de barre d'adresse Safari, et
// AirPlay/duplication d'écran vers une TV recopie simplement l'écran
// du téléphone tel quel).
const videoWrap = document.querySelector('.video-wrap');
const mqLandscape = window.matchMedia('(orientation: landscape)');
let hideControlsTimer = null;

function scheduleHideControls() {
  clearTimeout(hideControlsTimer);
  hideControlsTimer = setTimeout(() => {
    document.body.classList.remove('controls-visible');
  }, 3000);
}

function updateOrientation() {
  const active = mqLandscape.matches && screens.player.classList.contains('active');
  document.body.classList.toggle('landscape-player', active);
  if (active) {
    document.body.classList.add('controls-visible');
    scheduleHideControls();
  } else {
    clearTimeout(hideControlsTimer);
    document.body.classList.remove('controls-visible');
  }
}

mqLandscape.addEventListener('change', updateOrientation);

videoWrap.addEventListener('click', () => {
  if (!document.body.classList.contains('landscape-player')) return;
  const visible = document.body.classList.toggle('controls-visible');
  if (visible) scheduleHideControls();
  else clearTimeout(hideControlsTimer);
});

// ── Retour ─────────────────────────────────────────────────────────
btnBack.addEventListener('click', () => {
  audioEl.pause();
  audioEl.src = '';
  videoEl.pause();
  videoEl.src = '';
  inputSearch.value = '';
  searchResults.innerHTML = '';
  state.selectedVideo = null;
  showScreen('search');
  renderHistory();
});

// ── Init ───────────────────────────────────────────────────────────
showScreen('search');
renderHistory();
