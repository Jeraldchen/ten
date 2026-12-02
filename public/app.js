// Ten — front end (vanilla JS, no build step)
const $ = s => document.querySelector(s);
const state = { me: null, videos: [], muted: true, mode: 'login', commentVideo: null, profileUser: null };

// ---------- helpers ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {},
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { showAuth(); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function color(name) {
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 70% 45%)`;
}
const avatar = (name, cls = '') => `<div class="avatar ${cls}" style="background:${color(name)}">${esc(name[0])}</div>`;
function ago(iso) {
  const s = (Date.now() - new Date(iso.replace(' ', 'T') + 'Z')) / 1000;
  if (s < 60) return 'just now';
  for (const [u, n] of [['y', 31536000], ['w', 604800], ['d', 86400], ['h', 3600], ['m', 60]])
    if (s >= n) return `${Math.floor(s / n)}${u} ago`;
}
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- navigation ----------
const SCREENS = { feed: '#feed-screen', upload: '#upload-screen', profile: '#profile-screen', admin: '#admin-screen' };
function go(name, opts = {}) {
  Object.values(SCREENS).forEach(s => $(s).classList.add('hidden'));
  $(SCREENS[name]).classList.remove('hidden');
  document.querySelectorAll('.nav button').forEach(b =>
    b.classList.toggle('active', b.dataset.go === name && !(name === 'profile' && opts.user && opts.user !== state.me.username)));
  if (name !== 'feed') pauseAll();
  const load = name === 'feed' ? loadFeed(opts.focus)
    : name === 'profile' ? loadProfile(opts.user || state.me.username)
    : name === 'admin' ? loadAdmin() : null;
  // A failed load shouldn't leave a silent blank screen.
  load?.catch(err => toast(err.message === 'Failed to fetch' ? 'You’re offline. Try again.' : err.message));
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-go]');
  if (b) go(b.dataset.go);
});

// ---------- auth ----------
async function showAuth() {
  state.me = null;
  pauseAll();
  Object.values(SCREENS).forEach(s => $(s).classList.add('hidden'));
  $('#nav').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  const { members, maxMembers } = await fetch('/api/me').then(r => r.json());
  $('#seats').textContent = members >= maxMembers
    ? `All ${maxMembers} seats are taken.`
    : `${maxMembers - members} of ${maxMembers} seats left.`;
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  state.mode = t.dataset.mode;
  document.querySelectorAll('.tab').forEach(x => {
    x.classList.toggle('active', x === t);
    x.setAttribute('aria-selected', String(x === t));
  });
  $('.register-only').classList.toggle('hidden', state.mode !== 'register');
  $('#auth-submit').textContent = state.mode === 'register' ? 'Join Ten' : 'Log in';
  $('#auth-form [name=password]').autocomplete = state.mode === 'register' ? 'new-password' : 'current-password';
  $('#auth-error').textContent = '';
}));
$('#auth-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api(state.mode === 'register' ? '/api/register' : '/api/login', {
      method: 'POST', body: Object.fromEntries(f),
    });
    e.target.reset();
    start();
  } catch (err) { $('#auth-error').textContent = err.message; }
});

async function start() {
  state.config ??= await fetch('/api/config').then(r => r.json());
  const { user } = await fetch('/api/me').then(r => r.json());
  if (!user) return showAuth();
  state.me = user;
  $('#auth').classList.add('hidden');
  $('#nav').classList.remove('hidden');
  go('feed');
}

// ---------- feed ----------
let observer;
function pauseAll() { document.querySelectorAll('#feed video').forEach(v => v.pause()); }

async function loadFeed(focusId) {
  state.videos = await api('/api/videos');
  const feed = $('#feed');
  $('#feed-empty').classList.toggle('hidden', state.videos.length > 0);
  feed.innerHTML = state.videos.map(clipHTML).join('');
  observer?.disconnect();
  observer = new IntersectionObserver(entries => entries.forEach(en => {
    const v = en.target.querySelector('video');
    if (en.isIntersecting) {
      state.current = en.target;
      v.muted = state.muted; v.play().catch(() => {});
      en.target.querySelector('.paused').classList.add('hidden');
    } else { v.pause(); v.currentTime = 0; }
  }), { root: feed, threshold: 0.6 });
  feed.querySelectorAll('.clip').forEach(c => { observer.observe(c); fitVideo(c); });
  if (focusId) feed.querySelector(`[data-id="${focusId}"]`)?.scrollIntoView();
}

// Portrait videos fill the screen (cropping a little at most). Square and
// landscape videos would lose most of the picture that way, so they're shown
// whole, on a blurred, darkened copy of their own frame.
const WIDE_RATIO = 0.8; // width ÷ height at or above this counts as "wide"
function fitVideo(clip) {
  const video = clip.querySelector('video'), canvas = clip.querySelector('.clip-bg');
  const paintBackdrop = () => {
    if (!clip.classList.contains('wide') || !video.videoWidth) return;
    const g = canvas.getContext('2d'), s = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
    const w = video.videoWidth * s, h = video.videoHeight * s;
    try { g.drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h); } catch {}
  };
  const measure = () => clip.classList.toggle('wide', video.videoWidth / video.videoHeight >= WIDE_RATIO);
  video.addEventListener('loadedmetadata', measure);
  video.addEventListener('loadeddata', paintBackdrop);
  if (video.readyState >= 1) { measure(); paintBackdrop(); }
  video.addEventListener('playing', paintBackdrop, { once: true });
}

function clipHTML(v) {
  const mine = v.user_id === state.me.id;
  return `
  <article class="clip" data-id="${v.id}" aria-label="Video by @${esc(v.username)}">
    <canvas class="clip-bg" width="90" height="160"></canvas>
    <video src="${v.url}" loop playsinline preload="metadata" muted></video>
    <div class="paused hidden" aria-hidden="true">▶</div>
    <div class="shade"></div>
    <div class="meta">
      <button class="who" data-user="${esc(v.username)}">@${esc(v.username)} <span class="when">· ${ago(v.created_at)}</span></button>
      <div class="caption">${esc(v.caption)}</div>
    </div>
    <div class="rail">
      <button class="profile-btn" data-user="${esc(v.username)}" aria-label="@${esc(v.username)}'s profile">${avatar(v.username)}</button>
      ${likeButton(v)}
      <button class="comment-btn" aria-label="Comments, ${v.comments}"><span aria-hidden="true">💬</span><span aria-hidden="true">${v.comments}</span></button>
      ${mine ? `<button class="edit-btn" title="Edit caption"><span aria-hidden="true">✏️</span><span>Edit</span></button>
                <button class="delete-btn" title="Delete video"><span aria-hidden="true">🗑️</span><span>Delete</span></button>`
        : state.me.isAdmin ? `<button class="delete-btn" title="Remove this video (admin)" aria-label="Remove this video (admin)"><span aria-hidden="true">🛡️</span><span>Remove</span></button>` : ''}
    </div>
  </article>`;
}

const likeInner = v => `<span aria-hidden="true">${v.liked ? '❤️' : '🤍'}</span><span aria-hidden="true">${v.likes}</span>`;
const likeButton = v => `<button class="like ${v.liked ? 'on' : ''}" aria-pressed="${v.liked}" aria-label="Like, ${v.likes}">${likeInner(v)}</button>`;

const findVideo = id => state.videos.find(v => v.id === Number(id));

async function toggleLike(clip, forceOn = false) {
  const v = findVideo(clip.dataset.id);
  if (forceOn && v.liked) return;
  const on = !v.liked;
  try {
    const { likes } = await api(`/api/videos/${v.id}/like`, { method: on ? 'POST' : 'DELETE' });
    Object.assign(v, { liked: on, likes });
    const btn = clip.querySelector('.like');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', `Like, ${likes}`);
    btn.innerHTML = likeInner(v);
    btn.classList.remove('pop'); void btn.offsetWidth; btn.classList.add('pop');
  } catch (err) { toast(err.message); }
}

let tapTimer = null;
$('#feed').addEventListener('click', async e => {
  const clip = e.target.closest('.clip'); if (!clip) return;
  const v = findVideo(clip.dataset.id);
  const userEl = e.target.closest('[data-user]');
  if (userEl) return go('profile', { user: userEl.dataset.user });
  if (e.target.closest('.like')) return toggleLike(clip);
  if (e.target.closest('.comment-btn')) return openComments(v);
  if (e.target.closest('.edit-btn')) {
    const caption = prompt('Edit caption', v.caption);
    if (caption === null) return;
    try {
      const updated = await api(`/api/videos/${v.id}`, { method: 'PATCH', body: { caption } });
      v.caption = updated.caption;
      clip.querySelector('.caption').textContent = updated.caption;
      toast('Caption updated');
    } catch (err) { toast(err.message); }
    return;
  }
  if (e.target.closest('.delete-btn')) {
    const msg = v.user_id === state.me.id
      ? 'Delete this video for everyone? This cannot be undone.'
      : `Remove @${v.username}'s video as admin? This deletes it for everyone and cannot be undone.`;
    if (!confirm(msg)) return;
    try {
      await api(`/api/videos/${v.id}`, { method: 'DELETE' });
      toast('Video deleted');
      // Remove just this clip so the feed keeps its place.
      observer?.unobserve(clip);
      clip.remove();
      state.videos = state.videos.filter(x => x.id !== v.id);
      $('#feed-empty').classList.toggle('hidden', state.videos.length > 0);
    } catch (err) { toast(err.message); }
    return;
  }
  if (e.target.closest('.rail, .meta')) return;
  // Single tap = pause/play, double tap = like
  if (tapTimer) {
    clearTimeout(tapTimer); tapTimer = null;
    toggleLike(clip, true);
    const heart = document.createElement('div');
    heart.className = 'heart-burst'; heart.textContent = '❤️';
    clip.appendChild(heart); setTimeout(() => heart.remove(), 700);
    return;
  }
  tapTimer = setTimeout(() => { tapTimer = null; togglePlay(clip); }, 250);
});
function togglePlay(clip) {
  const video = clip.querySelector('video');
  if (video.paused) video.play().catch(() => {}); else video.pause();
  clip.querySelector('.paused').classList.toggle('hidden', !video.paused);
}

// Keyboard: Space/K plays or pauses, Up/Down (or J) moves between clips, L likes.
document.addEventListener('keydown', e => {
  if ($('#feed-screen').classList.contains('hidden') || $('#sheet').classList.contains('open')
    || $('#menu').classList.contains('open') || e.target.closest?.('input, textarea, button, [contenteditable]')
    || e.metaKey || e.ctrlKey || e.altKey) return;
  const clip = state.current; if (!clip) return;
  const step = dir => { e.preventDefault(); (dir > 0 ? clip.nextElementSibling : clip.previousElementSibling)?.scrollIntoView({ behavior: 'smooth' }); };
  if (e.key === ' ' || e.key === 'k') { e.preventDefault(); togglePlay(clip); }
  else if (e.key === 'ArrowDown' || e.key === 'j') step(1);
  else if (e.key === 'ArrowUp') step(-1);
  else if (e.key === 'l') toggleLike(clip);
});

$('#sound').addEventListener('click', () => {
  state.muted = !state.muted;
  $('#sound').textContent = state.muted ? '🔇' : '🔊';
  $('#sound').setAttribute('aria-pressed', String(!state.muted));
  document.querySelectorAll('#feed video').forEach(v => v.muted = state.muted);
});

// ---------- comments ----------
// Sheets remember what opened them, take focus, close on Escape, and give focus back.
let sheetOpener = null;
function openSheet(sheet, backdrop, focusEl) {
  sheetOpener = document.activeElement;
  sheet.classList.add('open'); backdrop.classList.remove('hidden');
  setTimeout(() => focusEl?.focus(), 50);
}
function closeSheet(sheet, backdrop) {
  if (!sheet.classList.contains('open')) return;
  sheet.classList.remove('open'); backdrop.classList.add('hidden');
  if (sheetOpener?.isConnected) sheetOpener.focus();
  sheetOpener = null;
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  closeComments(); closeMenu();
});

async function openComments(video) {
  state.commentVideo = video;
  // Don't show the previous video's comments while these load.
  $('#sheet-title').textContent = 'Comments';
  $('#comment-list').innerHTML = '<p class="no-comments">Loading…</p>';
  openSheet($('#sheet'), $('#sheet-backdrop'), $('#comment-form').body);
  try { await renderComments(); }
  catch (err) {
    if (state.commentVideo === video)
      $('#comment-list').innerHTML = `<p class="no-comments">Couldn’t load comments: ${esc(err.message)}</p>`;
  }
}
function closeComments() {
  closeSheet($('#sheet'), $('#sheet-backdrop'));
  state.commentVideo = null;
}
$('#sheet-close').addEventListener('click', closeComments);
$('#sheet-backdrop').addEventListener('click', closeComments);

async function renderComments() {
  const v = state.commentVideo;
  const list = await api(`/api/videos/${v.id}/comments`);
  if (state.commentVideo !== v) return; // sheet was closed or switched meanwhile
  v.comments = list.length;
  $('#sheet-title').textContent = `${list.length} comment${list.length === 1 ? '' : 's'}`;
  const btn = document.querySelector(`.clip[data-id="${v.id}"] .comment-btn`);
  if (btn) { btn.lastElementChild.textContent = list.length; btn.setAttribute('aria-label', `Comments, ${list.length}`); }
  $('#comment-list').innerHTML = list.length ? list.map(c => `
    <div class="comment" data-id="${c.id}">
      ${avatar(c.username)}
      <div class="body">
        <div class="name">@${esc(c.username)} · ${ago(c.created_at)}</div>
        <p>${esc(c.body)}</p>
        ${c.user_id === state.me.id ? `<div class="tools"><button class="c-edit">Edit</button><button class="c-del">Delete</button></div>`
          : state.me.isAdmin ? `<div class="tools"><button class="c-del">Remove (admin)</button></div>` : ''}
      </div>
    </div>`).join('') : '<p class="no-comments">No comments yet. Say something nice!</p>';
}
$('#comment-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = e.target.body, send = e.submitter || e.target.querySelector('button');
  if (!input.value.trim() || send.disabled) return;
  send.disabled = true; // no double posts from a double tap
  try {
    await api(`/api/videos/${state.commentVideo.id}/comments`, { method: 'POST', body: { body: input.value } });
    input.value = '';
    await renderComments();
    $('#comment-list').scrollTop = 1e9;
  } catch (err) { toast(err.message); }
  finally { send.disabled = false; }
});
$('#comment-list').addEventListener('click', async e => {
  const el = e.target.closest('.comment'); if (!el) return;
  const id = el.dataset.id;
  try {
    if (e.target.closest('.c-edit')) {
      const body = prompt('Edit comment', el.querySelector('p').textContent);
      if (body === null) return;
      await api(`/api/comments/${id}`, { method: 'PATCH', body: { body } });
      await renderComments();
    } else if (e.target.closest('.c-del')) {
      if (!confirm('Delete this comment?')) return;
      await api(`/api/comments/${id}`, { method: 'DELETE' });
      await renderComments();
    }
  } catch (err) { toast(err.message); }
});

// ---------- upload ----------
const fileInput = $('#upload-form [name=video]');
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0]; if (!file) return;
  const p = $('#preview');
  p.src = URL.createObjectURL(file); p.classList.remove('hidden'); p.play();
  $('#drop-text').classList.add('hidden');
});
// Local mode: send the file to our server (XHR, not fetch, so we get progress).
function uploadToServer(form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/videos');
    xhr.upload.onprogress = ev => { if (ev.lengthComputable) onProgress((ev.loaded / ev.total) * 100); };
    xhr.onload = () => {
      let data = {}; try { data = JSON.parse(xhr.responseText); } catch {}
      xhr.status === 200 ? resolve(data) : reject(new Error(data.error || 'Upload failed'));
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.send(new FormData(form));
  });
}
// Vercel mode: upload straight to Vercel Blob, then save the post.
async function uploadToBlob(file, caption, onProgress) {
  // Bundled copy of the @vercel/blob client (npm run vendor), served from our own origin.
  const { uploadPresigned } = await import('/vendor/blob-client.js');
  const ext = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' }[file.type] || '.mp4';
  const pathname = `videos/${state.me.id}/${crypto.randomUUID()}${ext}`;
  await uploadPresigned(pathname, file, {
    access: state.config.blobAccess,
    handleUploadUrl: '/api/blob-upload',
    onUploadProgress: ({ percentage }) => onProgress(percentage),
  });
  return api('/api/videos', { method: 'POST', body: { pathname, caption } });
}

$('#upload-form').addEventListener('submit', async e => {
  e.preventDefault();
  const file = fileInput.files[0];
  if (!file) return ($('#upload-error').textContent = 'Choose a video first');
  if (file.size > state.config.maxVideoBytes) return ($('#upload-error').textContent = `Video is over ${state.config.maxVideoMb} MB`);
  const btn = $('#upload-btn'), bar = $('#upload-progress');
  btn.disabled = true; bar.value = 0; bar.classList.remove('hidden'); $('#upload-error').textContent = '';
  const onProgress = p => { bar.value = p; bar.setAttribute('aria-valuetext', `${Math.round(p)}%`); };
  try {
    const caption = e.target.caption.value;
    const data = state.config.blob
      ? await uploadToBlob(file, caption, onProgress)
      : await uploadToServer(e.target, onProgress);
    e.target.reset();
    $('#preview').classList.add('hidden'); $('#preview').removeAttribute('src');
    $('#drop-text').classList.remove('hidden');
    toast('Posted!');
    go('feed', { focus: data.id });
  } catch (err) {
    $('#upload-error').textContent = err.message;
  } finally {
    btn.disabled = false; bar.classList.add('hidden');
  }
});

// ---------- profile ----------
async function loadProfile(username) {
  state.profileUser = username;
  const [users, videos] = await Promise.all([
    api('/api/users'), api(`/api/videos?user=${encodeURIComponent(username)}`),
  ]);
  const u = users.find(x => x.username.toLowerCase() === username.toLowerCase());
  if (!u) { toast('User not found'); if (username !== state.me.username) go('profile'); return; }
  const isMe = u.id === state.me.id;
  $('#profile-avatar').outerHTML = `<div class="avatar big" id="profile-avatar" style="background:${color(u.username)}">${esc(u.username[0])}</div>`;
  $('#profile-name').textContent = '@' + u.username;
  $('#profile-bio').textContent = u.bio || (isMe ? 'Add a bio so your friends know what you’re about.' : '');
  $('#profile-actions').innerHTML = isMe ? `
    ${state.me.isAdmin ? '<button class="ghost" data-go="admin">🛡️ Admin</button>' : ''}
    <button class="ghost" id="edit-bio">Edit bio</button>
    <button class="ghost" id="logout">Log out</button>
    ${state.me.isAdmin ? '' : '<button class="ghost danger" id="delete-account">Delete account</button>'}`
    : state.me.isAdmin ? `<div class="admin-bar" data-uid="${u.id}" data-name="${esc(u.username)}">
        <span class="admin-label">🛡️ Admin</span>${adminButtons(u)}</div>` : '';
  const likes = videos.reduce((n, v) => n + v.likes, 0);
  $('#profile-grid').innerHTML = videos.length
    ? videos.map(v => `<button class="tile" data-id="${v.id}" aria-label="Video${v.caption ? `: ${esc(v.caption.slice(0, 60))}` : ''}, ${v.likes} likes"><video src="${v.url}#t=0.1" muted preload="metadata" aria-hidden="true"></video><span aria-hidden="true">❤️ ${v.likes}</span></button>`).join('')
    : `<p class="grid-empty">${isMe ? 'You haven’t posted yet.' : 'No videos yet.'}</p>`;
  $('#profile-name').title = `${videos.length} videos · ${likes} likes`;
  const max = state.config.maxMembers;
  $('#member-count').textContent = `${users.length}/${max}`;
  $('#members').innerHTML = users.map(m => `
    <div class="member-row">
      <button class="member" data-member="${esc(m.username)}">${avatar(m.username)}
        <div><b>@${esc(m.username)}</b><small>${m.videos} video${m.videos === 1 ? '' : 's'}${m.id === state.me.id ? ' · you' : ''}</small></div>
      </button>
      ${state.me.isAdmin && m.id !== state.me.id
        ? `<button class="member-more" data-menu-uid="${m.id}" data-name="${esc(m.username)}" title="Manage @${esc(m.username)}" aria-label="Manage @${esc(m.username)}">⋯</button>` : ''}
    </div>`).join('') +
    Array.from({ length: Math.max(0, max - users.length) }, () =>
      `<div class="member empty-seat"><div class="avatar" style="background:#333">?</div><div><b>Open seat</b><small>Share the invite code</small></div></div>`).join('');
}
$('#profile-screen').addEventListener('click', async e => {
  const tile = e.target.closest('.tile');
  if (tile) return go('feed', { focus: tile.dataset.id });
  const more = e.target.closest('[data-menu-uid]');
  if (more) return openMenu(Number(more.dataset.menuUid), more.dataset.name);
  const m = e.target.closest('[data-member]');
  if (m) return go('profile', { user: m.dataset.member });
  try {
    if (e.target.id === 'edit-bio') {
      const bio = prompt(`Your bio (${state.config.bioMax} characters)`, state.me.bio || '');
      if (bio === null) return;
      state.me = { ...state.me, ...await api('/api/me', { method: 'PATCH', body: { bio } }) };
      loadProfile(state.me.username);
    } else if (e.target.id === 'logout') {
      await api('/api/logout', { method: 'POST' });
      showAuth();
    } else if (e.target.id === 'delete-account') {
      if (!confirm('Delete your account, videos, likes and comments? This frees your seat and cannot be undone.')) return;
      await api('/api/me', { method: 'DELETE' });
      showAuth();
    }
  } catch (err) { toast(err.message); }
});

// ---------- admin ----------
async function loadAdmin() {
  let data;
  try { data = await api('/api/admin'); } catch (err) { toast(err.message); return go('profile'); }
  $('#invite-form').code.value = data.inviteCode;
  $('#admin-count').textContent = `${data.users.length}/${data.maxMembers}`;
  $('#admin-users').innerHTML = data.users.map(u => `
    <div class="admin-user" data-id="${u.id}" data-name="${esc(u.username)}">
      ${avatar(u.username)}
      <div><b>@${esc(u.username)}</b>${u.isAdmin ? '<span class="badge">admin</span>' : ''}
        <small>${u.videos} video${u.videos === 1 ? '' : 's'} · ${u.comments} comment${u.comments === 1 ? '' : 's'} · joined ${ago(u.created_at)}</small></div>
      <div class="actions" data-uid="${u.id}" data-name="${esc(u.username)}">${adminButtons(u)}</div>
    </div>`).join('');
}

// ----- Admin actions, shared by the Admin screen, profiles and the member list -----
// The admin account itself can't be renamed or deleted from here (see server).
function adminButtons(u) {
  const self = u.id === state.me.id;
  return `${self ? '' : '<button class="ghost" data-admin-act="rename">Rename</button>'}
    <button class="ghost" data-admin-act="bio">Edit bio</button>
    <button class="ghost" data-admin-act="reset">Reset password</button>
    ${self ? '' : '<button class="ghost danger" data-admin-act="delete">Delete</button>'}`;
}

// Runs one admin action on a member. Returns what changed (or null if cancelled).
async function adminAct(action, id, name) {
  const patch = body => api(`/api/admin/users/${id}`, { method: 'PATCH', body });
  if (action === 'rename') {
    const username = prompt(`New username for @${name}`, name);
    if (username === null || username.trim() === name) return null;
    await patch({ username: username.trim() }); toast(`Renamed to @${username.trim()}`);
    return { renamed: username.trim() };
  }
  if (action === 'bio') {
    const users = await api('/api/users');
    const bio = prompt(`Bio for @${name}`, users.find(u => u.id === id)?.bio || '');
    if (bio === null) return null;
    await patch({ bio }); toast('Bio updated');
    return { bio };
  }
  if (action === 'reset') {
    if (!confirm(`Reset @${name}'s password? They'll be logged out everywhere and need the new password to log in.`)) return null;
    const { newPassword } = await patch({ resetPassword: true });
    await showSecret(`New password for @${name}`, newPassword);
    if (id === state.me.id) { showAuth(); return null; }
    return { reset: true };
  }
  if (action === 'delete') {
    if (!confirm(`Delete @${name}? This removes their account, videos, comments and likes, and frees their seat. It cannot be undone.`)) return null;
    await api(`/api/admin/users/${id}`, { method: 'DELETE' });
    toast(`@${name} deleted`);
    return { deleted: true };
  }
  return null;
}

// After an admin action, refresh whatever screen the admin is looking at.
function refreshAfterAdmin(name, result) {
  if (!result) return;
  if (!$('#admin-screen').classList.contains('hidden')) return loadAdmin();
  if (!$('#profile-screen').classList.contains('hidden')) {
    const viewing = (state.profileUser || '').toLowerCase() === name.toLowerCase();
    if (viewing && result.deleted) return go('profile');
    if (viewing && result.renamed) return loadProfile(result.renamed);
    return loadProfile(state.profileUser);
  }
}

// Any button with data-admin-act, inside an element carrying data-uid/data-name.
document.addEventListener('click', async e => {
  const btn = e.target.closest('[data-admin-act]'); if (!btn) return;
  const holder = btn.closest('[data-uid]');
  const id = Number(holder.dataset.uid), name = holder.dataset.name;
  closeMenu();
  try { refreshAfterAdmin(name, await adminAct(btn.dataset.adminAct, id, name)); }
  catch (err) { toast(err.message); }
});

// "⋯" next to a member in The Ten list opens a small action menu.
function openMenu(id, name) {
  $('#menu-title').textContent = `@${name}`;
  $('#menu-body').dataset.uid = id; $('#menu-body').dataset.name = name;
  $('#menu-body').innerHTML = `<button class="ghost" data-member-open="${esc(name)}">View profile</button>` + adminButtons({ id });
  openSheet($('#menu'), $('#menu-backdrop'), $('#menu-body button'));
}
function closeMenu() { closeSheet($('#menu'), $('#menu-backdrop')); }

// Shows a one-time secret (a reset password) in a modal with a Copy button.
function showSecret(title, value) {
  const dlg = $('#secret');
  $('#secret-title').textContent = title;
  $('#secret-value').value = value;
  dlg.showModal();
  $('#secret-value').select();
  return new Promise(resolve => dlg.addEventListener('close', () => { $('#secret-value').value = ''; resolve(); }, { once: true }));
}
$('#secret-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#secret-value').value); toast('Copied'); }
  catch { $('#secret-value').select(); toast('Select the password and copy it'); }
});
$('#menu-backdrop').addEventListener('click', closeMenu);
$('#menu-close').addEventListener('click', closeMenu);
$('#menu-body').addEventListener('click', e => {
  const open = e.target.closest('[data-member-open]');
  if (open) { closeMenu(); go('profile', { user: open.dataset.memberOpen }); }
});
$('#invite-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const { inviteCode } = await api('/api/admin/invite', { method: 'PUT', body: { code: e.target.code.value } });
    e.target.code.value = inviteCode;
    toast('Invite code updated');
  } catch (err) { toast(err.message); }
});

start();
