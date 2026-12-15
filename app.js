/* SHeard · 專輯書籤 v2
 * 資料：本機 localStorage 為主，登入後與 Supabase 雙向同步（新的修改勝出）
 * 資料來源：全部取自 Spotify（搜尋、演出者作品、曲目、最近播放），一律手動標記
 */
const CFG = window.HEARD_CONFIG || {};
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let toastT;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 1800); }

/* ================= 資料層 ================= */
const KEY = 'heard.v2';
const norm = s => (s || '').toLowerCase()
  .replace(/\s*[\(\[](deluxe|remaster|explicit|clean|expanded|anniversary|bonus|special)[^\)\]]*[\)\]]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, '').trim();
// 用「演出者名＋專輯名」當作唯一鍵，讓 Spotify、手動新增、以及舊版資料的同一張專輯對得起來
// 單曲／EP 另外加上「|s」：同名的專輯和單曲（例如專輯「空中飛人」和單曲「空中飛人」）是兩張不同的專輯
const isSingleType = t => t === 'Single' || t === 'EP';
// 專輯名不拿掉 (Deluxe)、(Remastered) 這類版本字：正常版和 Deluxe 版跟原生 Spotify 一樣是兩張不同的專輯（v88）
const normTitle = s => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').trim();
// kx：同一位演出者的作品清單裡有兩張名稱、類型都一樣的（Spotify 上是不同的兩張），第二張起加上 Spotify id 分開（v89）
const albumKey = a => `${norm(a.artist)}|${normTitle(a.title)}${isSingleType(a.type) ? '|s' : ''}${a.kx ? '|' + a.kx : ''}`;
// 舊資料的單曲沒有「|s」，搬到新的鍵（雲端也會跟著更新）
function migrateKeys() {
  const now = Date.now(); let n = 0;
  Object.keys(db.albums).forEach(k => {
    const a = db.albums[k]; if (!a || !a.artist || !a.title) return;
    const nk = albumKey(a); if (nk === k) return;
    const cur = db.albums[nk];
    if (!cur || (cur.updatedAt || 0) < (a.updatedAt || 0)) { db.albums[nk] = { ...a, updatedAt: now }; db.dirty[nk] = 1; }
    delete db.albums[k]; db.deleted[k] = now; db.dirty[k] = 1; n++;
  });
  if (n) save();
  return n;
}

const db = load();
function load() {
  try { const d = JSON.parse(localStorage.getItem(KEY)); if (d && d.albums) return Object.assign({ deleted: {}, dirty: {} }, d); } catch (e) {}
  const d = { albums: {}, deleted: {}, dirty: {}, settings: {} };
  // 從 v1 搬資料過來
  try {
    const old = JSON.parse(localStorage.getItem('heard.v1'));
    if (old?.albums) {
      Object.values(old.albums).forEach(a => {
        const k = albumKey(a);
        d.albums[k] = { ...a, status: 'heard', addedAt: a.heardAt || Date.now(), updatedAt: Date.now() };
        d.dirty[k] = 1;
      });
      if (old.settings) Object.assign(d.settings, old.settings);
    }
  } catch (e) {}
  return d;
}
// 想聽功能已移除：把舊的想聽資料刪掉（會同步刪除雲端）
function purgeWant() {
  const now = Date.now(); let n = 0;
  Object.keys(db.albums).forEach(k => { if (db.albums[k].status === 'want') { delete db.albums[k]; db.deleted[k] = now; db.dirty[k] = 1; n++; } });
  return n;
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) { toast('儲存失敗'); } }
const statusOf = k => db.albums[k]?.status || null;

function fromSpotify(al) {
  // 演出者作品清單裡用 album_group（就是原生 App 的分頁：專輯／單曲和迷你專輯），其他地方用 album_type
  const g = al.album_group, t = g === 'album' || g === 'single' || g === 'compilation' ? g : al.album_type;
  return {
    id: 'sp:' + al.id, spotifyId: al.id, title: al.name,
    artist: (al.artists || []).map(a => a.name).join(' & '), artistId: al.artists?.[0]?.id || '',
    date: al.release_date || '',
    type: t === 'single' ? ((al.total_tracks || 0) >= 4 ? 'EP' : 'Single') : t === 'compilation' ? 'Compilation' : 'Album',
    year: (al.release_date || '').slice(0, 4), tracks: al.total_tracks || 0,
    cover: al.images?.[0]?.url || ''
  };
}

/* 設定狀態：'heard' | 'archived' | null(移除) */
function setStatus(k, status) {
  const cur = db.albums[k];
  const now = Date.now();
  if (!status) {
    if (!cur) return;
    seen.set(k, cur); delete db.albums[k]; db.deleted[k] = now;
  } else if (cur) {
    cur.status = status; cur.updatedAt = now;
    if (status === 'heard') cur.heardAt = now;
  } else {
    const a = findAlbum(k); if (!a) return;
    const { _tracks, ...clean } = a;
    db.albums[k] = { ...clean, status, addedAt: now, updatedAt: now, heardAt: status === 'heard' ? now : null };
    delete db.deleted[k];
  }
  db.dirty[k] = 1; save(); scheduleSync();
  return true;
}
/* 防呆確認視窗，回傳 true / false */
function ask({ title, msg = '', ok = '確定', cancel = '保留' }) {
  return new Promise(done => {
    const el = document.createElement('div');
    el.className = 'dialog';
    el.innerHTML = `<div class="dialog-box" role="alertdialog" aria-modal="true">
      <h3>${esc(title)}</h3>${msg ? `<p>${msg}</p>` : ''}
      <div class="dialog-btns"><button class="btn" data-r="0">${esc(cancel)}</button><button class="btn danger" data-r="1">${esc(ok)}</button></div></div>`;
    const close = r => { el.classList.remove('show'); setTimeout(() => el.remove(), 180); done(r); };
    el.addEventListener('click', e => {
      e.stopPropagation();
      const b = e.target.closest('[data-r]');
      if (b) close(b.dataset.r === '1'); else if (e.target === el) close(false);
    });
    document.body.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
  });
}
const statusName = s => ({ heard: '已聽過', archived: '封存' })[s] || s;
// 「完成」：已聽過或封存，進度條都算進去
const isDone = s => s === 'heard' || s === 'archived';
async function toggle(k, status) {
  const was = statusOf(k);
  const a = db.albums[k];
  // 取消標記，或把「已聽過」改成其他狀態時，先確認
  if (a && (was === status || was === 'heard')) {
    const removing = was === status;
    const extra = removing && a.manual ? '<br><b>這是手動新增的專輯，取消後整筆資料會刪除。</b>' : '';
    const ok = await ask({
      title: removing ? `取消「${statusName(was)}」？` : `從「已聽過」改成「${statusName(status)}」？`,
      msg: `<b>${esc(a.title)}</b><br><span class="muted">${esc(a.artist)}</span>${extra}`,
      ok: removing ? `取消${statusName(was)}` : `改成${statusName(status)}`
    });
    if (!ok) return;
  }
  if (setStatus(k, was === status ? null : status) === false) return;
  toast(was === status ? ({ heard: '已取消「已聽過」', archived: '已取消封存' })[status]
    : ({ heard: '✓ 已聽過', archived: '已封存' })[status]);
  if (state.current) renderSheet();
  render();
}
function touch(k) { db.albums[k].updatedAt = Date.now(); db.dirty[k] = 1; save(); scheduleSync(); }

/* ================= Spotify 目錄（搜尋／演出者作品／曲目） ================= */
// 快取：記憶體＋存在手機上（重開 App 也不用重抓），大幅減少對 Spotify 的請求次數
const cache = new Map();
const PC_KEY = 'heard.spCache', PC_MAX = 150;
const pcache = (() => { try { return JSON.parse(localStorage.getItem(PC_KEY)) || {}; } catch (e) { return {}; } })();
const ttlFor = path => path.startsWith('/search') ? 864e5            // 搜尋：1 天
  : /^\/artists\/[^/]+\/albums/.test(path) ? 36e5                   // 演出者作品：1 小時（完整清單另存在 artistTotals；存太久會抓不到新專輯，各頁時間不同也會漏掉頁與頁交界的專輯）
  : /^\/(artists|albums)\//.test(path) ? 30 * 864e5
  : /^\/playlists\/[^/]+\/items/.test(path) ? 10 * 60e3 : 0;      // 清單裡的歌：10 分鐘            // 演出者資料、專輯曲目：30 天
const isEmptyResp = j => !j || (Array.isArray(j.items) && !j.items.length) || (j.albums && !(j.albums.items || []).length) || (j.artists && !j.name && !(j.artists.items || []).length);
Object.keys(pcache).forEach(k => { if (isEmptyResp(pcache[k]?.j)) delete pcache[k]; });
let pcSaveT = null;
function pcSave() {
  clearTimeout(pcSaveT);
  pcSaveT = setTimeout(() => {
    const keys = Object.keys(pcache);
    if (keys.length > PC_MAX) keys.sort((a, b) => pcache[a].t - pcache[b].t).slice(0, keys.length - PC_MAX).forEach(k => delete pcache[k]);
    try { localStorage.setItem(PC_KEY, JSON.stringify(pcache)); }
    catch (e) { Object.keys(pcache).sort((a, b) => pcache[a].t - pcache[b].t).slice(0, Math.ceil(Object.keys(pcache).length / 2)).forEach(k => delete pcache[k]); try { localStorage.setItem(PC_KEY, JSON.stringify(pcache)); } catch (e2) {} }
  }, 500);
}
// 下拉重新整理時：這些演出者（id 或名字）的作品不用快取，直接向 Spotify 重抓
const freshKeys = new Set();
const forceFresh = path => [...freshKeys].some(k => path.includes(k));
async function spCached(path) {
  const fresh = freshKeys.size && forceFresh(path);
  if (!fresh && cache.has(path)) return cache.get(path);
  const ttl = ttlFor(path), hit = pcache[path];
  if (!fresh && ttl && hit && Date.now() - hit.t < ttl) { cache.set(path, hit.j); return hit.j; }
  const j = await sp(path); cache.set(path, j);
  if (ttl && !isEmptyResp(j)) { pcache[path] = { t: Date.now(), j }; pcSave(); }
  return j;
}
const isSpId = id => /^[0-9A-Za-z]{22}$/.test(id || '');
const dedupe = list => { const m = new Map(); list.forEach(a => { const k = albumKey(a); if (!m.has(k)) m.set(k, a); }); return [...m.values()]; };
// 開發模式每次最多 10 筆，一次抓 3 頁（30 筆）
// Spotify 搜尋：先帶 market，失敗就不帶再試一次（開發模式有時會拒絕某些參數）
async function spSearch(type, q, offset = 0) {
  const enc = encodeURIComponent(q);
  // 帶 market 的搜尋會被開發模式拒絕（403），一律不帶
  return spCached(offset ? `/search?type=${type}&limit=10&offset=${offset}&q=${enc}` : `/search?type=${type}&limit=10&q=${enc}`);
}
async function searchAlbums(q) {
  const pages = await Promise.all([0].map(o => spSearch('album', q, o).catch(e => ({ err: e }))));
  if (pages.every(p => !p || p.err)) throw pages[0]?.err || new Error('搜尋失敗');
  return dedupe(pages.flatMap(p => p?.albums?.items || []).filter(Boolean).map(fromSpotify)).filter(notComp);
}
async function searchArtists(q) {
  const enc = encodeURIComponent(q);
  const pages = await Promise.all([0, 10].map(o => spCached(`/search?type=artist&limit=10&offset=${o}&q=${enc}`).catch(() => null)));
  if (pages.every(p => !p)) throw new Error('搜尋失敗');
  const m = new Map(); pages.flatMap(p => p?.artists?.items || []).filter(Boolean).forEach(x => m.set(x.id, x));
  return [...m.values()];
}
// 演出者頭貼：直接用 Spotify 上的演出者照片（取中等尺寸約 320px）
async function artistImage(id, name) {
  if (!isSpId(id)) return '';
  let im = [];
  try { im = (await spCached('/artists/' + id))?.images || []; }
  catch (e) {
    if (!name) throw e;           // 演出者端點被擋時，改從搜尋結果拿照片
    const j = await spSearch('artist', name);
    im = (j?.artists?.items || []).find(x => x?.id === id)?.images || [];
  }
  return (im.find(x => (x.width || 0) >= 200 && (x.width || 0) <= 400) || im[0] || {}).url || '';
}
// 演出者：照 Spotify 的相關度，名稱完全相同的排最前（不再用名稱過濾，中文搜尋英文名的演出者也找得到）
async function searchArtistsTop(q) {
  const j = await spSearch('artist', q);
  const list = (j?.artists?.items || []).filter(Boolean);
  const nq = norm(q);
  return list.sort((a, b) => (norm(b.name) === nq) - (norm(a.name) === nq)).slice(0, 5);
}
const isFresh = path => !(freshKeys.size && forceFresh(path)) && (cache.has(path) || (pcache[path] && Date.now() - pcache[path].t < ttlFor(path)));
let discBusy = 0;
const artistLoads = (() => { try { return JSON.parse(localStorage.getItem('heard.artistLoads')) || []; } catch (e) { return []; } })();   // 診斷用：最近幾次打開演出者頁的結果（存在手機上，重開 App 也看得到）
const saveLoads = () => { try { localStorage.setItem('heard.artistLoads', JSON.stringify(artistLoads)); } catch (e) {} };
// 抓演出者在 Spotify 上的全部作品（專輯、單曲和迷你專輯；不含參與的專輯與合輯）
// 開發模式每頁最多 10 筆，逐頁翻；每頁都存在手機上，中途被限流也會保留已抓到的，恢復後從斷掉的地方接著抓
// 回傳陣列；沒抓完時陣列帶 incomplete=true 與 err
// 先用演出者作品端點；被擋或失敗時，改用搜尋 artist:"名字" 找出他的作品（只留演出者裡有他的，等於不含參與的專輯）
let discStats = [];   // 診斷用：最近幾次抓演出者作品的統計
function logDisc(st, raw, r, err) {
  const byKey = new Map(); raw.forEach(al => { const a = fromSpotify(al), k = albumKey(a); (byKey.get(k) || byKey.set(k, []).get(k)).push(al.name + '/' + al.album_type); });
  discStats = [{ ...st, src: r.src, raw: raw.length, shown: r.length, err: err ? String(err.message || err).slice(0, 80) : '',
    merged: [...byKey.values()].filter(v => v.length > 1).slice(0, 15) }, ...discStats].slice(0, 4);
  return r;
}
async function artistAlbums(id, name, onPage, groups = 'album,single') {
  const out = [];
  const st = { name, at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), total: null, pages: 0, api: 0 };
  // 規則：Spotify 上「專輯」「單曲和迷你專輯」有幾張就顯示幾張，不自行合併或隱藏（只有同一個 Spotify id 重複出現才算一張）
  const finish = (err) => {
    const ids = new Set(), ks = new Set(), r = [];
    out.forEach(al => {
      if (!al?.id || ids.has(al.id)) return; ids.add(al.id);
      const a = fromSpotify(al); if (ks.has(albumKey(a))) a.kx = al.id;
      ks.add(albumKey(a)); r.push(a);
    });
    r.sort((a, b) => (b.date || b.year || '').localeCompare(a.date || a.year || ''));
    if (err) { r.incomplete = true; r.err = err.message || String(err); }
    return r;
  };
  discBusy++;
  try {
    let viaApi = !cooldownLeft('artists'), apiErr = null;
    if (viaApi) {
      let mk = '&market=from_token';
      // Spotify 的已知問題：一次要「專輯,單曲」兩種時，翻頁會漏掉作品（尤其排在後面的單曲和迷你專輯）。
      // 所以每一種分開抓、各自翻到底，再合在一起
      const gl = groups.split(','), gtot = {};
      for (let gi = 0; gi < gl.length && !apiErr; gi++) {
      const grp = gl[gi];
      if (gi) await sleep(1500);
      for (let off = 0; off < 2000; off += 10) {
        const path = `/artists/${id}/albums?include_groups=${grp}${mk}&limit=10&offset=${off}`;
        const net = !isFresh(path);
        let j;
        try { j = await spCached(path); }
        catch (e) {
          if (gi === 0 && off === 0 && mk && !/限制|上限|拒絕|過期|尚未|回應|連不上/.test(e.message)) { mk = ''; off -= 10; continue; }
          apiErr = e; break;
        }
        const items = (j?.items || []).filter(Boolean), tot = j?.total ?? 0;
        if (gi === 0 && off === 0 && mk && !items.length && !tot) { mk = ''; off -= 10; continue; }
        items.forEach(al => { if (!al.album_group) al.album_group = grp; });
        out.push(...items); st.pages++; st.api += items.length; if (off === 0) { st.total = (st.total || 0) + (j?.total ?? 0); gtot[grp] = j?.total ?? 0; }
        // Spotify 會把這個地區不能聽的作品從頁面裡拿掉，所以某一頁可能不滿 10 張、甚至是空的，但後面還有；
        // 以前遇到空頁就停，排在最後面的單曲和迷你專輯就會漏掉 → 改成照 total 翻到底
        if (off + 10 >= tot && !j?.next) break;
        if (onPage) onPage(finish());
        if (net) await sleep(1500);   // 翻頁放慢，避免短時間太多請求被 Spotify 限流
      }
      }
      // tot：每一種（專輯／單曲）Spotify 回報的總數；之後只要比這兩個數字就知道有沒有出新作品
      if (!apiErr && out.length) return logDisc(st, out, Object.assign(finish(), { src: 'api', tot: mk ? gtot : null }), apiErr);   // 完整清單；回傳空的才改用搜尋
    }
    // 只用 Spotify 的演出者作品端點（跟原生 App 的分頁一樣完整）；不再用搜尋拼湊：拼出來的不完整，又會一次打很多次搜尋被限流
    if (apiErr && !out.length) throw apiErr;
    return finish(apiErr);
  } finally { discBusy--; }
}
// 有沒有出新作品：每一種各問一次總數（每次只拿 1 筆，很省），跟上次完整抓的總數一樣就不用重抓整份
async function sameTotals(id, tot) {
  const gs = Object.keys(tot || {}); if (!gs.length) return false;
  for (let i = 0; i < gs.length; i++) {
    if (i) await sleep(1500);
    const j = await sp(`/artists/${id}/albums?include_groups=${gs[i]}&market=from_token&limit=1&offset=0`);
    if ((j?.total ?? -1) !== tot[gs[i]]) return false;
  }
  return true;
}
async function resolveArtistId(name) {
  const j = await spCached(`/search?type=artist&limit=10&q=${encodeURIComponent(name)}`);
  const r = j?.artists?.items || [];
  const hit = r.find(x => norm(x.name) === norm(name)) || r.find(x => norm(name).startsWith(norm(x.name)));
  return hit?.id || '';
}
// 舊資料（沒有 Spotify id）→ 找出對應的 Spotify 專輯
async function resolveAlbum(a) {
  const q = encodeURIComponent(`album:${a.title} artist:${a.artist.split(' & ')[0]}`);
  const j = await spCached(`/search?type=album&limit=10&q=${q}`);
  const k = albumKey(a);
  const hit = (j?.albums?.items || []).filter(Boolean).map(fromSpotify).find(x => albumKey(x) === k);
  return hit || null;
}
async function albumTracks(spotifyId) {
  const j = await spCached('/albums/' + spotifyId);
  const items = [...(j?.tracks?.items || [])];
  let next = j?.tracks?.next;
  while (next && items.length < 300) {
    const p = await spCached(next.replace('https://api.spotify.com/v1', ''));
    items.push(...(p?.items || [])); next = p?.next;
  }
  return items.map(x => ({ n: x.track_number, name: x.name, ms: x.duration_ms, id: x.id }));
}

/* ================= Spotify（PKCE，免後端） ================= */
const SP_KEY = 'heard.spotify';
const SP_SCOPES = 'user-read-currently-playing user-read-recently-played user-library-read playlist-read-private playlist-read-collaborative';
const hasLibScope = () => /user-library-read/.test(spTok?.scope || '');
// 缺少的權限（收藏與歌單都要）：缺了就在設定頁顯示「重新連結」
const missingScopes = () => SP_SCOPES.split(' ').filter(x => !(spTok?.scope || '').split(' ').includes(x));
let spTok = (() => { try { return JSON.parse(localStorage.getItem(SP_KEY)); } catch (e) { return null; } })();
// 換了 Spotify Client ID（例如舊 App 被限流、改用新 App）：舊的登入和冷卻紀錄都作廢，要重新連結
const spClientChanged = (() => {
  const prev = localStorage.getItem('heard.spClient'), cur = CFG.SPOTIFY_CLIENT_ID || '';
  localStorage.setItem('heard.spClient', cur);
  if (prev === null || prev === cur) return false;
  spTok = null; localStorage.removeItem(SP_KEY); localStorage.removeItem('heard.spCool');
  return true;
})();
const spOn = () => !!(CFG.SPOTIFY_CLIENT_ID && spTok?.refresh);
const spRedirect = () => location.origin + location.pathname.replace(/index\.html$/, '');
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function spotifyLogin() {
  if (location.hostname === 'localhost') { // Spotify 不接受 localhost，要用 127.0.0.1
    location.href = location.href.replace('//localhost', '//127.0.0.1'); return;
  }
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const st = b64url(crypto.getRandomValues(new Uint8Array(12)));
  localStorage.setItem('heard.pkce', JSON.stringify({ verifier, st }));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: CFG.SPOTIFY_CLIENT_ID, response_type: 'code', redirect_uri: spRedirect(),
    code_challenge_method: 'S256', code_challenge: challenge, scope: SP_SCOPES, state: st,
    show_dialog: 'true'          // 一定顯示授權畫面，新增的權限（例如歌單）才會被同意
  });
}
async function spTokenReq(body) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CFG.SPOTIFY_CLIENT_ID, ...body })
  });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error_description || j.error || res.status);
  spTok = { access: j.access_token, refresh: j.refresh_token || spTok?.refresh, exp: Date.now() + (j.expires_in - 60) * 1000, scope: j.scope ?? spTok?.scope ?? '' };
  localStorage.setItem(SP_KEY, JSON.stringify(spTok));
}
async function spotifyCallback() {
  const p = new URLSearchParams(location.search);
  if (!p.has('code') && !p.has('error')) return;
  history.replaceState(null, '', spRedirect());
  if (p.get('error')) return toast('Spotify 連結已取消');
  const saved = JSON.parse(localStorage.getItem('heard.pkce') || '{}');
  localStorage.removeItem('heard.pkce');
  if (saved.st !== p.get('state')) return toast('Spotify 驗證失敗，請再試一次');
  try { await spTokenReq({ grant_type: 'authorization_code', code: p.get('code'), redirect_uri: spRedirect(), code_verifier: saved.verifier }); toast('✓ 已連結 Spotify'); }
  catch (e) { toast('Spotify 連結失敗：' + e.message); }
}
function spotifyLogout() { spTok = null; localStorage.removeItem(SP_KEY); state.sp = {}; }
// 診斷紀錄：最近 20 次 Spotify 請求的路徑、狀態、筆數、錯誤訊息（只存在這台裝置，方便找問題）
const spLog = (() => { try { return JSON.parse(localStorage.getItem('heard.spLog')) || []; } catch (e) { return []; } })();
function logSp(entry) {
  spLog.unshift({ t: Date.now(), ...entry }); spLog.length = Math.min(spLog.length, 20);
  try { localStorage.setItem('heard.spLog', JSON.stringify(spLog)); } catch (e) {}
}
function countOf(j) {
  if (!j) return '無內容';
  if (Array.isArray(j)) return `已收藏 ${j.filter(Boolean).length}/${j.length}`;
  const parts = [];
  if (j.albums) parts.push(`專輯 ${j.albums.items?.length ?? 0}/${j.albums.total ?? '?'}`);
  if (j.artists && !j.name) parts.push(`演出者 ${j.artists.items?.length ?? 0}/${j.artists.total ?? '?'}`);
  if (Array.isArray(j.items)) parts.push(`項目 ${j.items.length}/${j.total ?? '?'}`);
  if (j.name) parts.push(j.name);
  return parts.join('、') || '有回應';
}
async function sp(path, retry = true) {
  try { const j = await spRaw(path, retry); logSp({ path, ok: true, info: countOf(j) }); return j; }
  catch (e) { logSp({ path, ok: false, info: e.message }); throw e; }
}
// 被 Spotify 限流時的冷卻：記在手機上（重開 App 不會重置），連續被擋會逐次加長：30 秒 → 2 分 → 8 分 → 30 分 → 1 小時
const COOL_KEY = 'heard.spCool';
// Spotify 會只擋某一類端點（例如演出者作品被擋、搜尋和最近播放正常），所以冷卻分開記：artists / search / me / albums
const bucketOf = path => (path.split(/[/?]/)[1] || '');
const spCool = (() => { try { const c = JSON.parse(localStorage.getItem(COOL_KEY)) || {}; return c.until !== undefined ? {} : c; } catch (e) { return {}; } })();
Object.values(spCool).forEach(c => { if (c && c.until > Date.now() + 60e3) c.until = Date.now() + 60e3; });   // 舊版自己加長到 20 分鐘，改成照 Spotify 說的秒數
// 演出者作品或搜尋被 Spotify 擋過、還沒成功過一次：背景完全不去抓，免得處罰被延長
const spBlocked = () => !!(spCool.artists?.strikes || spCool.search?.strikes);
const saveCool = () => { try { localStorage.setItem(COOL_KEY, JSON.stringify(spCool)); } catch (e) {} };
const cooldownLeft = b => {
  const left = x => Math.max(0, Math.ceil(((x?.until || 0) - Date.now()) / 1000));
  return b ? left(spCool[b]) : Math.max(0, ...Object.values(spCool).map(left));
};
const fmtWait = sec => sec >= 60 ? `${Math.ceil(sec / 60)} 分鐘` : `${sec} 秒`;
async function spRaw(path, retry = true) {
  if (!spTok) throw new Error('尚未連結 Spotify');
  const bk = bucketOf(path), cb = spCool[bk] ||= { until: 0, strikes: 0 };
  if (cooldownLeft(bk)) throw new Error(`Spotify 暫時限制請求，約 ${fmtWait(cooldownLeft(bk))}後自動恢復`);
  if (!spTok.access || Date.now() > spTok.exp) {
    try { await spTokenReq({ grant_type: 'refresh_token', refresh_token: spTok.refresh }); }
    catch (e) { spotifyLogout(); render(); throw new Error('Spotify 登入已過期，請重新連結'); }
  }
  // 個人資料（最近播放、正在播放）每次都要最新的，不讓瀏覽器用快取
  // 最多等 15 秒：Spotify 沒回應時不要讓畫面一直轉圈
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 15000);
  let res;
  try { res = await fetch('https://api.spotify.com/v1' + path, { headers: { Authorization: 'Bearer ' + spTok.access }, cache: path.startsWith('/me') ? 'no-store' : 'default', signal: ac.signal }); }
  catch (e) { throw new Error(e.name === 'AbortError' ? 'Spotify 沒有回應（等了 15 秒）' : '連不上 Spotify，請檢查網路'); }
  finally { clearTimeout(to); }
  if (res.ok && cb.strikes) { cb.strikes = 0; saveCool(); if (!spBlocked()) setTimeout(pumpArtistTotals, 5000); }   // Spotify 放行了，背景才恢復
  if (res.status === 204) return null;
  if (res.status === 401 && retry) { spTok.exp = 0; return spRaw(path, false); }
  if (res.status === 403) throw new Error('Spotify 拒絕存取：請確認你的帳號已加入開發者後台的 User Management，且 App 擁有者有 Premium');
  if (res.status === 429) {
    let reason = ''; try { reason = (await res.json())?.reason || ''; } catch (e) {}
    const ra = +(res.headers.get('Retry-After') || 0);
    cb.strikes++;
    // 照 Spotify 說的秒數等；看不到 Retry-After 就等 1 分鐘（背景不會自己試，只有打開演出者頁才會試）
    const wait = ra > 0 ? ra : reason === 'QUOTA_EXCEEDED' ? 600 : 60;
    cb.lastT = Date.now(); cb.last = { at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), path: path.slice(0, 80), ra: res.headers.get('Retry-After'), reason, wait };
    cb.until = Date.now() + wait * 1000; saveCool();
    throw new Error((reason === 'QUOTA_EXCEEDED' ? '已達 Spotify 用量上限' : 'Spotify 暫時限制請求') + `，約 ${fmtWait(wait)}後自動恢復（${bk}，第 ${cb.strikes} 次，429 retry-after=${res.headers.get('Retry-After') ?? '看不到'}${reason ? '，' + reason : ''}）`);
  }
  if (!res.ok) {
    let msg = ''; try { msg = (await res.json())?.error?.message || ''; } catch (e) {}
    throw new Error('Spotify 錯誤 ' + res.status + (msg ? '：' + msg : ''));
  }
  return res.json();
}
async function spNowPlaying() {
  const j = await sp('/me/player/currently-playing');
  if (!j?.item?.album) return null;
  return { album: remember([fromSpotify(j.item.album)])[0], track: j.item.name, playing: j.is_playing };
}
async function spRecent() {
  // 正在播放的專輯也算進最近播放（Spotify 要等歌播完才會寫進最近播放紀錄），放在最前面
  const [j, now] = await Promise.all([sp('/me/player/recently-played?limit=50'), sp('/me/player/currently-playing').catch(() => null)]);
  const m = new Map();
  const cur = now?.item?.album && notComp(fromSpotify(now.item.album)) ? fromSpotify(now.item.album) : null;
  if (cur) m.set(albumKey(cur), cur);
  (j?.items || []).forEach(it => { const a = fromSpotify(it.track.album); const k = albumKey(a); if (!m.has(k)) m.set(k, a); });
  return remember([...m.values()].filter(notComp).slice(0, 10));   // 首頁只放最新 10 張
}

/* ================= 雲端同步（Supabase） ================= */
let sb = null, sbUser = null, syncing = false, syncT = null;
const syncOn = () => !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
function loadScript(src) { return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); }); }
async function initSync() {
  if (!syncOn()) return;
  try {
    await loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js');
    sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { auth: { persistSession: true, storageKey: 'heard.sb' } });
    const { data } = await sb.auth.getSession();
    sbUser = data.session?.user || null;
    sb.auth.onAuthStateChange((_e, s) => { sbUser = s?.user || null; });
    render();
    if (sbUser) syncNow();
  } catch (e) { console.warn('sync init failed', e); }
}
function scheduleSync() { if (!sbUser) return; clearTimeout(syncT); syncT = setTimeout(syncNow, 1500); }
async function syncNow(manual) {
  if (!sb || !sbUser || syncing) return;
  syncing = true; state.syncErr = ''; updateDot();
  try {
    // 1. 拉下雲端全部資料，時間較新的覆蓋本機
    let metaChanged = false;
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from('albums').select('key,data,deleted,updated_at').range(from, from + 999);
      if (error) throw error;
      data.forEach(r => {
        if (r.key === META_RS) {             // 最近搜尋：時間較新的一方為準
          const ts = Number(r.updated_at);
          if (ts > recentSearchesAt) { applyRemoteRecentSearches(r.data?.items, ts); delete db.dirty[META_RS]; metaChanged = true; }
          else if (ts === recentSearchesAt) delete db.dirty[META_RS];
          return;
        }
        if (r.key === META_FA) {
          const ts = Number(r.updated_at);
          if (ts > followedAt) { applyRemoteFollowed(r.data?.items, ts); delete db.dirty[META_FA]; }
          else if (ts === followedAt) delete db.dirty[META_FA];
          return;
        }
        if (r.key === META_PL) {
          const ts = Number(r.updated_at);
          if (ts > myPlsAt) { applyRemoteMyPls(r.data?.items, ts); delete db.dirty[META_PL]; metaChanged = true; }
          else if (ts === myPlsAt) delete db.dirty[META_PL];
          return;
        }
        if (r.key.startsWith('__meta:')) return;
        const k = r.key, localTs = db.albums[k]?.updatedAt ?? db.deleted[k] ?? 0, ts = Number(r.updated_at);
        if (ts > localTs) {
          if (r.deleted) { delete db.albums[k]; db.deleted[k] = ts; delete db.dirty[k]; }
          else if (r.data?.status === 'want') { delete db.albums[k]; db.deleted[k] = Date.now(); db.dirty[k] = 1; }
          else { db.albums[k] = r.data; delete db.deleted[k]; delete db.dirty[k]; }
        } else if (ts === localTs) delete db.dirty[k];
      });
      if (data.length < 1000) break;
    }
    if (migrateKeys()) metaChanged = true;   // 其他裝置用舊版存的單曲，搬到新的鍵
    // 2. 推上本機有改過的
    const rows = Object.keys(db.dirty).map(k => k === META_RS
      ? { user_id: sbUser.id, key: k, data: { items: recentSearches }, deleted: false, updated_at: recentSearchesAt || Date.now() }
      : k === META_FA
      ? { user_id: sbUser.id, key: k, data: { items: followed }, deleted: false, updated_at: followedAt || Date.now() }
      : k === META_PL
      ? { user_id: sbUser.id, key: k, data: { items: myPls }, deleted: false, updated_at: myPlsAt || Date.now() }
      : db.albums[k]
      ? { user_id: sbUser.id, key: k, data: db.albums[k], deleted: false, updated_at: db.albums[k].updatedAt || Date.now() }
      : { user_id: sbUser.id, key: k, data: {}, deleted: true, updated_at: db.deleted[k] || Date.now() });
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const { error } = await sb.from('albums').upsert(chunk, { onConflict: 'user_id,key' });
      if (error) throw error;
      chunk.forEach(r => delete db.dirty[r.key]);
    }
    db.lastSync = Date.now(); save();
    if (manual) toast('✓ 已同步');
    if (metaChanged && state.searchFocus && !state.q) updateSearchBody();
  } catch (e) { state.syncErr = e.message || String(e); if (manual) toast('同步失敗'); console.warn(e); }
  syncing = false;
  if (state.current || (state.tab === 'search' && !state.view)) { updateDot(); if (state.tab === 'search' && !state.view && !state.current && !state.searchFocus) updateSearchBody(); }
  else render();
}
function updateDot() {
  const d = $('#syncDot'); if (!d) return;
  d.className = 'dot ' + (syncing ? 'busy' : (sbUser && !state.syncErr ? '' : 'off'));
}

/* ================= 狀態 ================= */
const state = {
  tab: 'search', view: null, q: '', mode: 'album', results: null, loading: false,
  libFilter: (() => { try { return localStorage.getItem('heard.libFilter') || null; } catch (e) { return null; } })(), archFilter: null, archQ: '', artQ: '', sf: null, resKind: null, libQ: '', current: null, sp: {}, syncErr: '', login: {}
};
const seen = new Map();
function remember(list) { list.forEach(a => { const k = albumKey(a); const old = seen.get(k); seen.set(k, old ? { ...old, ...a, _tracks: old._tracks } : a); }); return list; }
const findAlbum = k => db.albums[k] || seen.get(k);
const typeLabel = t => ({ Album: '專輯', EP: 'EP', Single: '單曲', Compilation: '合輯' })[t] || t;
// 跟 Spotify 一樣的發行類型分組
// 整個 App 都不算「參與的專輯」和「合輯」（使用者規則）
const RELEASES = [['Album', '專輯'], ['SingleEP', '單曲和迷你專輯']];
const notComp = a => a && a.type !== 'Compilation';
const myAlbums = () => Object.values(db.albums).filter(notComp);
const inGroup = (a, g) => !g ? true : g === 'Album' ? a.type === 'Album' : g === 'SingleEP' ? (a.type === 'Single' || a.type === 'EP') : g === 'Compilation' ? a.type === 'Compilation' : true;
// Spotify 式單選標籤：選了一個就只留「✕＋已選的」，再點一次或按 ✕ 取消回到全部
function chipBar(scope, opts, sel, style = '') {
  const on = opts.find(([v]) => v === sel);
  return `<div class="chips" style="${style}">${on
    ? `<button class="chip x" data-f="${scope}" data-v="" aria-label="清除篩選">✕</button><button class="chip on" data-f="${scope}" data-v="">${on[1]}</button>`
    : opts.map(([v, l]) => `<button class="chip" data-f="${scope}" data-v="${v}">${l}</button>`).join('')}</div>`;
}

const I = {
  collIc: '<svg width="15" height="15" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10.5" fill="currentColor"/><path d="M7.5 12.3l3 3 6-6.3" fill="none" stroke="#121212" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9 17.5 19 6.5"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  mark: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h12v17l-6-4-6 4z"/></svg>',
  markOn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h12v17l-6-4-6 4z"/></svg>',
  search: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  gear: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  archiveOn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1.2"/><path d="M5 9v10.5a.5.5 0 0 0 .5.5h13a.5.5 0 0 0 .5-.5V9z"/><path d="M10 13.5h4" stroke="#fff"/></svg>',
  archive: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1.2"/><path d="M5 9v10.5a.5.5 0 0 0 .5.5h13a.5.5 0 0 0 .5-.5V9M10 13.5h4"/></svg>',
  sort: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 6h16M7 12h10M10 18h4"/></svg>',
  flip: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/></svg>',
  v_grid: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>',
  v_small: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="5" height="5" rx="1"/><rect x="9.5" y="3" width="5" height="5" rx="1"/><rect x="16" y="3" width="5" height="5" rx="1"/><rect x="3" y="9.5" width="5" height="5" rx="1"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><rect x="16" y="9.5" width="5" height="5" rx="1"/><rect x="3" y="16" width="5" height="5" rx="1"/><rect x="9.5" y="16" width="5" height="5" rx="1"/><rect x="16" y="16" width="5" height="5" rx="1"/></svg>',
  v_list: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="4" width="5" height="5" rx="1"/><rect x="3" y="15" width="5" height="5" rx="1"/><path d="M11 5.5h10M11 8h6M11 16.5h10M11 19h6"/></svg>',
  savedOn: '<svg width="18" height="18" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M7.5 12.3l3 3 6-6.3" fill="none" stroke="#121212" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="m15 5-7 7 7 7"/></svg>'
};
const gearBtn = () => `<button class="icon-btn" data-act="menu" aria-label="設定">${I.gear}${syncOn() ? `<span id="syncDot" class="dot ${syncing ? 'busy' : (sbUser && !state.syncErr ? '' : 'off')}"></span>` : ''}</button>`;

/* ================= 畫面 ================= */
// 回到上一頁時恢復原本的捲動位置；返回手勢拖動時，底下要顯示上一頁的畫面
let baseY = 0, baseSnap = null, viewShown = false;
const APP_VER = 'v119';
const pageY = () => Math.max(window.scrollY || 0, document.scrollingElement?.scrollTop || 0, document.body.scrollTop || 0);
function onPageScroll() {
  const y = pageY();
  if (!state.view) baseY = y;
  document.documentElement.classList.toggle('scrolled', y > 4);
  // 搜尋欄固定在頂部時，下方顯示漸層遮罩
  const sr = (!state.view || state.view.type === 'archive') && document.querySelector('#app .search-row');
  if (sr) {
    const stickTop = parseFloat(getComputedStyle(sr).top) || 0;
    sr.classList.toggle('stuck', y > 0 && sr.getBoundingClientRect().top <= stickTop + 0.5);
  }
  // 頁面標題往上推出畫面時淡出
  const hd = (!state.view || state.view.type === 'archive') && document.querySelector('#app > .home-head > header.top, #app > header.top');
  if (hd) {
    const bb = $('#app > .backbar');
    const r = hd.getBoundingClientRect(), topLine = bb ? bb.getBoundingClientRect().bottom : parseFloat(getComputedStyle($('#app')).paddingTop) || 0;
    const p = Math.min(1, Math.max(0, (topLine - r.top) / Math.max(1, r.height)));
    hd.style.opacity = p ? String(1 - p) : '';
  }
}
// iPhone 主畫面 App 有時不會在 window 觸發 scroll，所以多種方式一起偵測
addEventListener('scroll', onPageScroll, { passive: true });
document.addEventListener('scroll', onPageScroll, { passive: true, capture: true });
document.addEventListener('touchmove', () => requestAnimationFrame(onPageScroll), { passive: true });
document.addEventListener('touchend', () => { onPageScroll(); setTimeout(onPageScroll, 300); setTimeout(onPageScroll, 1200); }, { passive: true });
setInterval(onPageScroll, 500);
function render() {
  if (state.view && !viewShown) baseSnap = { html: $('#app').innerHTML, cls: $('#app').className, y: baseY };
  viewShown = !!state.view;
  $('#app').classList.toggle('search-mode', state.tab === 'search' && !state.view && !!state.searchFocus);
  document.querySelectorAll('nav.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  const app = $('#app');
  if (state.view?.type === 'artist') return renderArtist(app);
  if (state.view?.type === 'archive') return renderArchive(app);
  if (state.view?.type === 'playlist') return renderPlaylist(app);
  ({ search: renderSearch, heard: renderLib, artists: renderArtists, playlists: renderPlaylists })[state.tab](app);
}

function albumCard(a, no) {
  const k = albumKey(a), s = statusOf(k);
  return `<div class="card${s === 'archived' ? ' is-arch' : ''}" data-open="${esc(k)}">
    <div class="cover">
      ${a.cover ? `<img loading="lazy" src="${esc(a.cover)}" alt="">` : '<div class="ph">♪</div>'}
      ${a.type !== 'Album' ? `<span class="badge">${typeLabel(a.type)}</span>` : ''}
      <div class="acts">
        ${s !== 'heard' ? `<button class="mini ${s === 'archived' ? 'arch' : ''}" data-arch="${esc(k)}" aria-label="封存">${I.archive}</button>` : ''}
        <button class="mini ${s === 'heard' ? 'heard' : ''}" data-heard="${esc(k)}" aria-label="已聽過">${s === 'heard' ? I.check : I.check}</button>
      </div>
    </div>
    <div class="t">${no ? `<span class="no">#${no}</span>` : ''}${esc(a.title)}</div>
    <div class="a">${s === 'heard' ? '<span class="lbl-w"><span class="lbl heard">✓ 已聽過</span> · </span>' : s === 'archived' ? '<span class="lbl-w"><span class="lbl arch">已封存</span> · </span>' : ''}${esc(a.artist)}${a.year ? ' · ' + a.year : ''}</div>
  </div>`;
}

/* 列表式的一列 */
function albumRow(a, no) {
  const k = albumKey(a), s = statusOf(k);
  return `<div class="arow${s === 'archived' ? ' is-arch' : ''}" data-open="${esc(k)}">
    ${no ? `<span class="arow-no">${no}</span>` : ''}
    <div class="arow-cover">${a.cover ? `<img loading="lazy" src="${esc(a.cover)}" alt="">` : '<div class="ph" style="font-size:20px">♪</div>'}</div>
    <div class="arow-main">
      <div class="arow-t">${esc(a.title)}</div>
      <div class="arow-a">${esc(a.artist)}</div>
      <div class="arow-m">${state.view?.type === 'artist' && state.view.newKeys?.has(k) && !isDone(s) ? '<span class="lbl new">新</span> · ' : ''}${typeLabel(a.type)}${a.year ? ' · ' + a.year : ''}</div>
    </div>
    <div class="arow-acts">
        ${s !== 'heard' ? `<button class="mini ${s === 'archived' ? 'arch' : ''}" data-arch="${esc(k)}" aria-label="封存">${I.archive}</button>` : ''}
      <button class="mini ${s === 'heard' ? 'heard' : ''}" data-heard="${esc(k)}" aria-label="已聽過">${s === 'heard' ? I.check : I.check}</button>
    </div>
  </div>`;
}
const VIEWS = [['grid', '大圖示'], ['small', '小圖示'], ['list', '列表']];
function viewOf(st) { db.settings.view ??= {}; return db.settings.view[st] || 'list'; }
const viewBtn = (st, extra = '') => { const l = viewOf(st) === 'list'; return `<button class="icon-btn" data-act="viewToggle" data-st="${st}" aria-label="${l ? '圖示' : '列表'}"${extra}>${l ? I.v_grid : I.v_list}</button>`; };

/* ---------- 首頁（搜尋＋最近播放） ---------- */
// 搜尋結果區塊（只更新這塊，打字時輸入框不會被重畫、鍵盤也不會收起）
function searchBodyHTML() {
  const r = state.results;
  if (state.searchFocus && !r && !state.q) return recentSearchHTML();
  if (!r) return state.loading ? '<div class="spinner"></div>' : homeHTML();
  const artists = r.artists || [], albums = remember(r.albums || []);
  if (!artists.length && !albums.length) return state.loading ? '<div class="spinner"></div>'
    : r.err ? `<div class="empty">搜尋失敗<br><span class="small">${esc(r.err)}</span></div>` : '<div class="empty">找不到結果</div>';
  const img = x => x.images?.[x.images.length - 1]?.url || x.images?.[0]?.url || '';
  const row = a => sRowAlbum(a, albumKey(a)) + albumActs(albumKey(a)) + '</div>';
  const disc = remember(r.disc || []);
  const discKeys = new Set(disc.map(albumKey));
  const top = artists[0];
  // 跟 Spotify 一樣：最相關的演出者在最上面；接著列出他的全部作品，再來是其他符合的專輯與演出者
  const discHTML = !top ? '' : r.discLoading ? '<div class="spinner sm"></div>'
    : disc.length ? RELEASES.map(([g, l]) => {
        const list = disc.filter(a => inGroup(a, g));
        return list.length ? `<div class="s-sub">${l}</div>${list.map(row).join('')}` : '';
      }).join('') : '';
  const others = albums.filter(a => !discKeys.has(albumKey(a)));
  return `<div class="slist" style="margin-top:6px">
    ${top ? sRowArtist(top.name, top.id, img(top)) + '</div>' : ''}
    ${discHTML}
    ${others.length ? `${disc.length ? '<div class="s-sub">其他專輯</div>' : ''}${others.map(row).join('')}` : ''}
    ${artists.slice(1, 4).length ? `<div class="s-sub">其他演出者</div>${artists.slice(1, 4).map(x => sRowArtist(x.name, x.id, img(x)) + '</div>').join('')}` : ''}
  </div>`;
}
/* ---------- 最近搜尋（像 Spotify：記錄從搜尋結果點開的專輯／演出者，存在這台裝置） ---------- */
// 跨裝置同步：存在雲端 albums 表的一列特殊資料（key = META_RS），不會被當成專輯
const RS_KEY = 'heard.recentSearches', RS_AT = 'heard.recentSearchesAt', RS_MAX = 20, META_RS = '__meta:recentSearches';
let recentSearches = (() => { try { return JSON.parse(localStorage.getItem(RS_KEY)) || []; } catch (e) { return []; } })();
let recentSearchesAt = +(localStorage.getItem(RS_AT) || 0);
function saveRecentSearches() {
  recentSearchesAt = Date.now();
  try { localStorage.setItem(RS_KEY, JSON.stringify(recentSearches)); localStorage.setItem(RS_AT, String(recentSearchesAt)); } catch (e) {}
  db.dirty[META_RS] = 1; save(); scheduleSync();
}
function applyRemoteRecentSearches(items, ts) {
  recentSearches = Array.isArray(items) ? items.slice(0, RS_MAX) : []; recentSearchesAt = ts;
  try { localStorage.setItem(RS_KEY, JSON.stringify(recentSearches)); localStorage.setItem(RS_AT, String(ts)); } catch (e) {}
}
// 加入的演出者：不用標記專輯也能出現在演出者列表；跨裝置同步（key = META_FA）
const FA_KEY = 'heard.followed', FA_AT = 'heard.followedAt', META_FA = '__meta:followedArtists';
let followed = (() => { try { return JSON.parse(localStorage.getItem(FA_KEY)) || []; } catch (e) { return []; } })();
let followedAt = +(localStorage.getItem(FA_AT) || 0);
// followed 裡 hidden:true 的是「移除的演出者」：不出現在演出者列表，但已聽過／封存的標記全部保留
const isFollowed = name => followed.some(x => norm(x.name) === norm(name) && !x.hidden);
const isHiddenArtist = name => followed.some(x => norm(x.name) === norm(name) && x.hidden);
const inArtistList = name => !isHiddenArtist(name) && (isFollowed(name) || myAlbums().some(a => norm(a.artist) === norm(name) && a.status !== 'archived'));
function saveFollowed() {
  followedAt = Date.now();
  try { localStorage.setItem(FA_KEY, JSON.stringify(followed)); localStorage.setItem(FA_AT, String(followedAt)); } catch (e) {}
  db.dirty[META_FA] = 1; save(); scheduleSync();
}
// 加入的 Spotify 清單（只放使用者自己挑的，不是全部）；跨裝置同步（key = META_PL）
const MP_KEY = 'heard.myPlaylists', MP_AT = 'heard.myPlaylistsAt', META_PL = '__meta:playlists';
let myPls = (() => { try { return JSON.parse(localStorage.getItem(MP_KEY)) || []; } catch (e) { return []; } })();
let myPlsAt = +(localStorage.getItem(MP_AT) || 0);
function saveMyPls() {
  myPlsAt = Date.now();
  try { localStorage.setItem(MP_KEY, JSON.stringify(myPls)); localStorage.setItem(MP_AT, String(myPlsAt)); } catch (e) {}
  db.dirty[META_PL] = 1; save(); scheduleSync();
}
function applyRemoteMyPls(items, ts) {
  myPls = Array.isArray(items) ? items : []; myPlsAt = ts;
  try { localStorage.setItem(MP_KEY, JSON.stringify(myPls)); localStorage.setItem(MP_AT, String(ts)); } catch (e) {}
}
// 收藏：歌出現在「清單」分頁加入的清單裡就算收藏。記每份清單的歌 id 與演出者 id（清單沒變就不重抓）
const PA_KEY = 'heard.plArt';
let plArt = (() => { try { return JSON.parse(localStorage.getItem(PA_KEY)) || {}; } catch (e) { return {}; } })();
const savePlArt = () => { try { localStorage.setItem(PA_KEY, JSON.stringify(plArt)); } catch (e) {} };
let plArtBusy = false;
async function syncPlArt() {
  if (plArtBusy || !spOn() || !myPls.length) return;
  plArtBusy = true;
  try {
    for (const p of [...myPls]) {
      const old = plArt[p.id];
      if (old && Date.now() - old.at < 10 * 60e3) continue;
      let snap = null;
      try { snap = (await sp(`/playlists/${p.id}?fields=snapshot_id`))?.snapshot_id || null; } catch (e) {}
      // 清單沒改過（snapshot 一樣）就不重抓；問不到 snapshot 時 6 小時內也不重抓
      if (old && (snap ? old.snap === snap : Date.now() - old.got < 6 * 36e5)) { old.at = Date.now(); savePlArt(); continue; }
      const t = [];
      for (let off = 0; off < 10000; off += 50) {
        const j = await sp(`/playlists/${p.id}/items?limit=50&offset=${off}`);
        (j?.items || []).forEach(it => { const tr = it?.item || it?.track; if (tr?.id && tr.type !== 'episode') t.push([tr.id, (tr.artists || []).map(a => a.id).filter(Boolean).join(',')]); });
        if (!j?.next) break;
        await sleep(500);
      }
      plArt[p.id] = { snap, at: Date.now(), got: Date.now(), t };
      savePlArt();
    }
    Object.keys(plArt).forEach(id => { if (!myPls.some(p => p.id === id)) delete plArt[id]; });
    savePlArt();
  } catch (e) { console.warn('plArt', e); }
  finally { plArtBusy = false; }
  if (state.view?.type === 'artist' && !$('#sheet.show')) render();
}
// 這位演出者有幾首歌在加入的清單裡（同一首歌在好幾份清單只算一次）；還沒整理好回傳 null
function collectedFor(artistId) {
  if (!isSpId(artistId) || !myPls.length) return null;
  if (myPls.some(p => !plArt[p.id])) return null;
  const s = new Set();
  myPls.forEach(p => plArt[p.id].t.forEach(([tid, a]) => { if (a.split(',').includes(artistId)) s.add(tid); }));
  return s.size;
}
function applyRemoteFollowed(items, ts) {
  followed = Array.isArray(items) ? items : []; followedAt = ts;
  try { localStorage.setItem(FA_KEY, JSON.stringify(followed)); localStorage.setItem(FA_AT, String(ts)); } catch (e) {}
}
function setFollow(name, id, on) {
  followed = followed.filter(x => norm(x.name) !== norm(name));
  followed.unshift(on ? { name, id: id || '', at: Date.now() } : { name, id: id || '', at: Date.now(), hidden: true });
  saveFollowed();
}
function addRecentSearch(item) {
  const id = item.type + ':' + (item.type === 'album' ? item.key : norm(item.name));
  recentSearches = [{ ...item, id }, ...recentSearches.filter(x => x.id !== id)].slice(0, RS_MAX);
  saveRecentSearches();
}
const xIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
function sRowAlbum(a, k, extra = '') {
  const s = statusOf(k);
  return `<div class="srow${s === 'archived' ? ' is-arch' : ''}" data-open="${esc(k)}"${extra}>
    <div class="srow-img">${a.cover ? `<img loading="lazy" src="${esc(a.cover)}" alt="">` : '<div class="ph" style="font-size:22px">♪</div>'}</div>
    <div class="srow-txt"><div class="srow-t">${esc(a.title)}</div><div class="srow-s">${s === 'heard' ? '<span class="lbl heard">已聽過</span> • ' : s === 'archived' ? '<span class="lbl arch">已封存</span> • ' : ''}${typeLabel(a.type)} • ${esc(a.artist)}</div></div>`;
}
function sRowArtist(name, id, img, extra = '') {
  return `<div class="srow" data-artist="${esc(id || '')}" data-name="${esc(name)}"${extra}>
    <div class="srow-img round">${img ? `<img loading="lazy" src="${esc(img)}" alt="">` : `<span>${esc(name[0])}</span>`}</div>
    <div class="srow-txt"><div class="srow-t">${esc(name)}</div><div class="srow-s">演出者</div></div>`;
}
const albumActs = k => { const s = statusOf(k); return `<div class="srow-acts">
  ${s !== 'heard' ? `<button class="mini ${s === 'archived' ? 'arch' : ''}" data-arch="${esc(k)}" aria-label="封存">${I.archive}</button>` : ''}
  <button class="mini ${s === 'heard' ? 'heard' : ''}" data-heard="${esc(k)}" aria-label="已聽過">${I.check}</button></div>`; };
function recentSearchHTML() {
  if (!recentSearches.length) return '';
  return `<div class="s-title">最近搜尋</div><div class="slist">${recentSearches.map((x, i) => {
    const xb = `<button class="srow-x" data-rmrecent="${i}" aria-label="移除">${xIcon}</button></div>`;
    if (x.type === 'album') { remember([x.album]); return sRowAlbum(x.album, x.key, ' data-rs="1"') + xb; }
    return sRowArtist(x.name, x.artistId, x.img, ' data-rs="1"') + xb;
  }).join('')}</div>
  <div style="text-align:center"><button class="s-clear" data-act="clearRecent">清除最近搜尋</button></div>`;
}

function updateSearchBody() {
  const el = $('#sres');
  if (el && state.tab === 'search' && !state.view) el.innerHTML = searchBodyHTML(); else render();
}
let searchT = null, searchSeq = 0;
function renderSearch(app) {
  app.innerHTML = `
    <div class="home-head"><header class="top"><h1>首頁</h1>${gearBtn()}</header></div>
    <div class="search-row${state.searchFocus ? ' focus' : ''}">
      <form class="search" id="sform"><svg class="s-ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.6-4.6"/></svg><input id="q" type="search" enterkeyhint="search" placeholder="你想收聽什麼？" value="${esc(state.q)}" autocomplete="off" autocorrect="off" spellcheck="false"></form>
      <button class="text-btn search-cancel" data-act="searchCancel">取消</button>
    </div>
    <div id="sres">${searchBodyHTML()}</div>`;
  $('#sform').onsubmit = e => { e.preventDefault(); $('#q').blur(); clearTimeout(searchT); doSearch($('#q').value.trim()); };
  // 跟 Spotify 一樣邊打邊搜尋
  $('#q').addEventListener('input', e => {
    const q = e.target.value.trim();
    clearTimeout(searchT);
    if (!q) { searchSeq++; state.results = null; state.q = ''; state.loading = false; updateSearchBody(); return; }
    searchT = setTimeout(() => doSearch(q), 700);
  });
  const onFocus = () => {
    if (state.searchFocus) return;
    state.searchFocus = true;
    enterSearchMode();
  };
  $('#q').addEventListener('focus', onFocus);
  $('#q').addEventListener('pointerdown', onFocus);
  if (!state.results && !state.loading && spOn()) loadSpotifyHome();
}
function endSearch() {
  clearTimeout(searchT); searchSeq++;
  state.searchFocus = false; state.results = null; state.q = ''; state.loading = false;
  const q = $('#q'); if (q) { q.value = ''; q.blur(); }
  exitSearchMode();
}
/* 搜尋轉場（FLIP）：先用 transform 把搜尋列和內容滑上去、標題淡出，動畫結束才真正收起標題，
   全程不改版面高度，所以不會掉幀。時間 0.65 秒、iOS 系統彈簧感曲線 cubic-bezier(.32,.72,0,1) */
const SM_MS = 650, SM_EASE = 'cubic-bezier(.32,.72,0,1)';
let smT = null;
function smEls() { return { app: $('#app'), head: $('.home-head'), row: $('.search-row'), res: $('#sres') }; }
function smClear(...els) { els.forEach(e => { if (e) { e.style.transition = ''; e.style.transform = ''; e.style.opacity = ''; } }); }
function enterSearchMode() {
  const { app, head, row, res } = smEls(); if (!head || !row) return;
  clearTimeout(smT);
  const h = head.offsetHeight + parseFloat(getComputedStyle(head.firstElementChild).marginBottom || 0);
  if (scrollY >= h - 1) {                // 已經往下捲、搜尋欄固定在頂部：直接切換，不做位移動畫
    app.classList.add('search-mode'); row.classList.add('focus');
    if (!state.q) res.innerHTML = searchBodyHTML();
    window.scrollTo(0, 0); return;
  }
  if (scrollY > 0) window.scrollTo(0, 0);
  row.classList.add('focus');
  if (!state.q) { res.style.opacity = '0'; res.innerHTML = searchBodyHTML(); }
  void row.offsetHeight;
  head.style.transition = `opacity ${SM_MS * .6}ms ${SM_EASE}, transform ${SM_MS}ms ${SM_EASE}`;
  head.style.opacity = '0'; head.style.transform = 'translateY(-10px)';
  [row, res].forEach(e => { e.style.transition = `transform ${SM_MS}ms ${SM_EASE}, opacity ${SM_MS}ms ${SM_EASE}`; e.style.transform = `translateY(${-h}px)`; });
  res.style.opacity = '1';
  smT = setTimeout(() => {               // 動畫結束：真正收起標題，同一格移除位移，畫面不會跳
    [head, row, res].forEach(e => { e.style.transition = 'none'; });
    app.classList.add('search-mode');
    smClear(head, row, res);
  }, SM_MS + 20);
}
function exitSearchMode() {
  const { app, head, row, res } = smEls();
  clearTimeout(smT);
  if (scrollY > 0) window.scrollTo(0, 0);
  if (!head || !row) { app.classList.remove('search-mode'); return updateSearchBody(); }
  [head, row, res].forEach(e => { e.style.transition = 'none'; });
  app.classList.remove('search-mode');
  row.classList.remove('focus');
  const h = head.offsetHeight + parseFloat(getComputedStyle(head.firstElementChild).marginBottom || 0);
  head.style.opacity = '0'; head.style.transform = 'translateY(-10px)';
  row.style.transform = res.style.transform = `translateY(${-h}px)`;
  res.style.opacity = '0'; res.innerHTML = searchBodyHTML();
  void row.offsetHeight;
  head.style.transition = `opacity ${SM_MS}ms ${SM_EASE}, transform ${SM_MS}ms ${SM_EASE}`;
  [row, res].forEach(e => { e.style.transition = `transform ${SM_MS}ms ${SM_EASE}, opacity ${SM_MS}ms ${SM_EASE}`; });
  head.style.opacity = '1'; head.style.transform = '';
  row.style.transform = res.style.transform = ''; res.style.opacity = '1';
  smT = setTimeout(() => smClear(head, row, res), SM_MS + 20);
}

function homeHTML() {
  if (!spOn()) return `<div class="panel" style="text-align:center;margin-top:8px">
      <b>連結 Spotify</b><div class="muted small" style="margin:4px 0 12px">搜尋、演出者作品和最近播放都來自 Spotify，連結後才能使用</div>
      <button class="btn primary" data-act="spLogin">連結 Spotify</button></div>`;
  const s = state.sp;
  const sec = (title, inner, extra = '') => `<div class="section-h"><span>${title}</span>${extra}</div>${inner}`;
  const recent = s.recent === undefined ? '<div class="spinner sm"></div>'
    : s.recent.filter(a => inGroup(a, state.sf)).length ? `<div class="grid">${s.recent.filter(a => inGroup(a, state.sf)).map(a => albumCard(a)).join('')}</div>` : '<div class="muted small">沒有最近播放紀錄</div>';
  return `${s.err ? `<div class="panel err">${esc(s.err)}</div>` : ''}
    ${sec('最近播放的專輯', recent)}`;
}

let spLoading = null;
function loadSpotifyHome(force) {
  if (spLoading) return spLoading;          // 已經在抓：等同一次的結果
  const s = state.sp;
  if (!force && s.loadedAt && Date.now() - s.loadedAt < 60000) return Promise.resolve();
  return spLoading = loadSpotifyHome_(s).finally(() => { spLoading = null; });
}
async function loadSpotifyHome_(s) {
  s.loadedAt = Date.now(); s.err = '';
  const tasks = [
    spRecent().then(v => s.recent = v)
  ];
  const res = await Promise.allSettled(tasks);
  const fail = res.find(x => x.status === 'rejected');
  if (fail) { s.err = fail.reason.message; s.recent ??= []; }
  if (state.tab === 'search' && !state.view && !state.results && !state.current) updateSearchBody();
}
async function doSearch(q) {
  if (!q) return;
  if (!spOn()) return toast('請先連結 Spotify');
  if (q === state.q && state.results && !state.loading) return;
  const seq = ++searchSeq;
  state.q = q; state.loading = true;
  if (!state.results) updateSearchBody();
  const [al, ar] = await Promise.allSettled([searchAlbums(q), searchArtistsTop(q)]);
  if (seq !== searchSeq) return;               // 已經有更新的搜尋，丟掉舊結果
  state.loading = false;
  const artists = ar.status === 'fulfilled' ? ar.value : [];
  state.results = { albums: al.status === 'fulfilled' ? al.value : [], artists,
    err: al.status === 'rejected' && ar.status === 'rejected' ? (al.reason?.message || '連線失敗') : '' };
  updateSearchBody();
  // 搜到演出者時，把他的專輯、單曲和迷你專輯全部列出來
  const top = artists[0];
  if (top?.id) {
    state.results.discFor = top.id; state.results.discLoading = true; updateSearchBody();
    try { const disc = await artistAlbums(top.id, top.name); if (seq === searchSeq) state.results.disc = disc; }
    catch (e) { if (seq === searchSeq) state.results.discErr = e.message; }
    if (seq === searchSeq) { state.results.discLoading = false; updateSearchBody(); }
  }
}

/* ---------- 已聽過 ---------- */
// 已聽過頁與封存頁共用：各自有搜尋字、篩選、排序、檢視方式
// 排序設定的對象：封存頁是 'archived'，其他就是目前的 tab
const libSt = () => state.view?.type === 'archive' ? 'archived' : state.tab === 'playlists' && !state.view ? 'plists' : state.tab;
const libQ = st => st === 'archived' ? state.archQ : state.libQ;
const libF = st => st === 'archived' ? state.archFilter : state.libFilter;
function renderLib(app, status = 'heard') {
  const isH = status === 'heard', name = isH ? '已聽過' : '已封存';
  let list = myAlbums().filter(a => a.status === status);
  const total = list.length, artists = new Set(list.map(a => norm(a.artist))).size;
  const lf = libF(status), lqs = libQ(status), vk = isH ? 'heard' : 'archive';
  if (lf) list = list.filter(a => inGroup(a, lf));
  if (lqs) { const q = lqs.toLowerCase(); list = list.filter(a => (a.title + ' ' + a.artist).toLowerCase().includes(q)); }
  const so = sortOf(status), sdef = sortsFor(status)[so.key];
  list.sort((a, b) => { const r = sdef.cmp(a, b, status) || timeOf(a, status) - timeOf(b, status); return so.desc ? -r : r; });
  remember(list);
  app.innerHTML = `${isH ? '' : `<div class="backbar plain"><button class="back" data-act="back">${I.back}返回</button></div>`}
    <div class="home-head"><header class="top"><div><h1>${name}</h1>${isH ? (total ? `<button class="sub sub-link" data-act="months">每月統計 ›</button>` : '') : `<div class="sub">${total} 張專輯 · ${artists} 位演出者</div>`}</div>${isH ? gearBtn() : ''}</header></div>
    ${total ? `<div class="search-row${isH ? '' : ' under-back'}" style="padding-bottom:10px"><div class="search">${I.search}<input id="lq" type="search" placeholder="在${name}裡搜尋" value="${esc(lqs)}"></div></div>
    ${chipBar('lib', RELEASES, lf)}
    <div class="row-between" style="margin-bottom:12px">
      <button class="sort-btn" data-act="sortMenu">${I.sort}<span>${sdef.label(status)}</span></button>
      <div style="display:flex;gap:6px">${viewBtn(vk, ' style="width:34px;height:34px"')}<button class="icon-btn" data-act="sortFlip" aria-label="反轉順序" style="width:34px;height:34px">${I.flip}</button></div>
    </div>
    ${!list.length ? '<div class="empty">沒有符合的專輯</div>'
      : viewOf(vk) === 'list' ? `<div class="alist">${list.map((a, i) => albumRow(a, list.length - i)).join('')}</div>`
      : `<div class="grid small">${list.map(a => albumCard(a)).join('')}</div>`}`
    : isH ? `<div class="empty"><b>還沒有已聽過的專輯</b>到「首頁」找專輯，點 <span class="inline-ic">${I.check}</span> 標記已聽過</div>` : '<div class="empty">沒有封存的專輯</div>'}
    ${isH && archiveCount() ? `<button class="archive-link" data-act="archive">${I.archive}已封存 ${archiveCount()} 張 ›</button>` : ''}`;
  const lq = $('#lq'); if (lq) lq.oninput = e => { state[isH ? 'libQ' : 'archQ'] = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#lq'); n.focus(); n.setSelectionRange(pos, pos); };
}

/* ---------- 每月聽幾張 ---------- */
// 已聽過＋封存（封存也算聽過）依「標記已聽過」的時間分月；只用手機上的資料，不連 Spotify
function monthCounts() {
  const m = new Map();
  myAlbums().filter(a => a.status === 'heard' && inGroup(a, 'Album')).forEach(a => {   // 只算「已聽過」裡「專輯」分頁的：封存、單曲、EP、合輯都不算
    const t = a.heardAt || a.addedAt; if (!t) return;
    const d = new Date(t), k = d.getFullYear() * 12 + d.getMonth();
    m.set(k, (m.get(k) || 0) + 1);
  });
  const d = new Date(), now = d.getFullYear() * 12 + d.getMonth();
  return { m, now: m.get(now) || 0, cur: now };
}
function openMonths() {
  state.current = null;
  const { m, cur } = monthCounts();
  const first = Math.min(cur, ...m.keys()), max = Math.max(1, ...m.values());
  let html = '', year = null;
  for (let k = cur; k >= first; k--) {
    const y = Math.floor(k / 12), mo = k % 12 + 1, n = m.get(k) || 0;
    if (y !== year) {
      year = y; let sum = 0; for (let j = y * 12; j < y * 12 + 12; j++) sum += m.get(j) || 0;
      html += `<div class="mon-y"><span>${y} 年</span><span>共 ${sum} 張</span></div>`;
    }
    html += `<div class="mon"><span class="mon-l">${mo} 月</span><div class="mon-b"><i style="width:${n / max * 100}%"></i></div><span class="mon-n${n ? '' : ' muted'}">${n}</span></div>`;
  }
  $('#sheet').innerHTML = `<div class="grab"></div><div class="sort-sheet"><div class="sort-h">每月統計</div>${html}</div>`;
  showSheet();
}

/* ---------- 排序 ---------- */
// 筆畫排序：從第一個字開始逐字比筆畫（同筆畫數同一個字排在一起），不依賴手機瀏覽器的排序規則
// strokes.js 內是依筆畫排好的常用漢字表；英文／數字開頭的排在中文前面（依字母），再接中文依筆畫
const colLatin = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
let strokeRank = null;
const rankOf = ch => (strokeRank ||= new Map([...(window.STROKE_ORDER || '')].map((c, i) => [c, i]))).get(ch);
const colStroke = { compare(a, b) {
  const A = [...String(a || '').trim()], B = [...String(b || '').trim()];
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    if (i >= A.length) return -1; if (i >= B.length) return 1;
    const ra = rankOf(A[i]), rb = rankOf(B[i]);
    if (ra !== undefined && rb !== undefined) { if (ra !== rb) return ra - rb; continue; }
    if (ra !== undefined) return 1; if (rb !== undefined) return -1;   // 由少到多：英文／數字在中文前面
    return colLatin.compare(A.slice(i).join(''), B.slice(i).join(''));
  }
  return 0;
} };
const timeOf = (a, st) => (st === 'heard' ? a.heardAt : st === 'archived' ? a.updatedAt : a.addedAt) || a.addedAt || 0;
// 每個排序：cmp 是「遞增」比較；dirs[0] 是遞增的說法、dirs[1] 是遞減；def 為預設是否遞減
const SORTS = {
  time:   { label: () => '最近新增', dirs: ['舊 → 新', '新 → 舊'], def: true,  cmp: (a, b, st) => timeOf(a, st) - timeOf(b, st) },
  artist: { label: () => '演出者',   dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.artist, b.artist) || (a.year || '').localeCompare(b.year || '') },
  title:  { label: () => '專輯', dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.title, b.title) }
};
// 演出者頁的排序：筆畫、聽過進度
const ARTIST_SORTS = {
  pct:  { label: () => '進度', dirs: ['低 → 高', '高 → 低'], def: true,  cmp: (a, b) => (a.pg ? a.pg.pct : -1) - (b.pg ? b.pg.pct : -1) },
  name: { label: () => '演出者',     dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.name, b.name) }
};
// 清單裡的歌：預設照 Spotify 上的順序；其他排序跟其他分頁同一套規則（筆畫、英文／數字在前），相同時再比歌名
const PL_SORTS = {
  custom: { label: () => '自訂順序', dirs: ['原本順序', '倒過來'], def: false, cmp: (a, b) => a.i - b.i },
  time:   { label: () => '最近新增', dirs: ['舊 → 新', '新 → 舊'], def: true,  cmp: (a, b) => (a.added || 0) - (b.added || 0) },
  title:  { label: () => '歌名',     dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.name, b.name) },
  artist: { label: () => '演出者',   dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.artists, b.artists) || colStroke.compare(a.album, b.album) },
  album:  { label: () => '專輯',     dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.album, b.album) }
};
// 清單分頁（加入的清單列表）的排序；置頂的清單永遠排在最上面
const PLS_SORTS = {
  time:  { label: () => '最近新增', dirs: ['舊 → 新', '新 → 舊'], def: true,  cmp: (a, b) => (a.at || 0) - (b.at || 0) },
  name:  { label: () => '清單',     dirs: ['少 → 多', '多 → 少'], def: false, cmp: (a, b) => colStroke.compare(a.name, b.name) },
  count: { label: () => '歌曲數',   dirs: ['少 → 多', '多 → 少'], def: true,  cmp: (a, b) => (a.n ?? -1) - (b.n ?? -1) }
};
const sortsFor = st => st === 'artists' ? ARTIST_SORTS : st === 'playlists' ? PL_SORTS : st === 'plists' ? PLS_SORTS : SORTS;
function sortOf(st) {
  db.settings.sort ??= {};
  const s = db.settings.sort[st], S = sortsFor(st);
  return s && S[s.key] ? s : (st === 'artists' ? { key: 'pct', desc: true } : st === 'playlists' ? { key: 'custom', desc: false } : { key: 'time', desc: true });
}
function setSort(st, key) {
  const cur = sortOf(st);
  db.settings.sort[st] = cur.key === key ? { key, desc: !cur.desc } : { key, desc: sortsFor(st)[key].def };
  save();
}
function openSortMenu() {
  state.current = null;
  const st = libSt(), cur = sortOf(st);
  $('#sheet').innerHTML = `<div class="grab"></div><div class="sort-sheet"><div class="sort-h">分類方法</div>
    ${Object.entries(sortsFor(st)).map(([k, o]) => {
      const on = cur.key === k;
      return `<button class="sort-opt ${on ? 'on' : ''}" data-sort="${k}"><span>${o.label(st)}</span>${on ? I.check : ''}</button>`;
    }).join('')}</div>`;
  showSheet();
}

/* ---------- 封存 ---------- */
function renderArchive(app) { renderLib(app, 'archived'); }
const archiveCount = () => myAlbums().filter(a => a.status === 'archived').length;

/* ---------- 演出者 ---------- */
// 刪除演出者＝移除這位演出者所有的標記（已聽過／封存），會同步到雲端
async function deleteArtist(name) {
  const albums = Object.values(db.albums).filter(a => norm(a.artist) === norm(name));
  if (!albums.length) {
    if (!isFollowed(name)) return;
    const ok = await ask({ title: `移除「${name}」？`, msg: '會從演出者列表移除這位演出者。', ok: '移除', cancel: '取消' });
    if (!ok) { closeSwipes(); return; }
    setFollow(name, '', false); render(); return toast(`已移除「${name}」`);
  }
  const n = st => albums.filter(a => a.status === st).length;
  const parts = [['heard', '已聽過'], ['archived', '封存']].filter(([st]) => n(st)).map(([st, l]) => `${l} ${n(st)}`);
  const ok = await ask({
    title: `刪除「${name}」？`,
    msg: `會移除這位演出者全部 ${albums.length} 張的標記（${parts.join('、')}），無法復原。`,
    ok: '刪除', cancel: '取消'
  });
  if (!ok) { closeSwipes(); return; }
  const now = Date.now();
  albums.forEach(a => { const k = albumKey(a); delete db.albums[k]; db.deleted[k] = now; db.dirty[k] = 1; });
  if (isFollowed(name)) setFollow(name, '', false);
  delete artistTotals[norm(name)];
  try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); } catch (e) {}
  save(); scheduleSync();
  render(); toast(`已刪除「${name}」`);
}
// 清單分頁：長按某份清單（電腦上按右鍵）跳出選單：置頂／取消置頂、移除
let lpFired = 0;
(() => {
  let t = null, x0 = 0, y0 = 0;
  const cancel = () => { clearTimeout(t); t = null; };
  document.addEventListener('touchstart', e => {
    const el = e.target.closest('[data-act="plOpen"]'); if (!el || e.touches.length !== 1) return;
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; cancel();
    t = setTimeout(() => { t = null; lpFired = Date.now(); navigator.vibrate?.(10); openPlMenu(el.dataset.id); }, 500);
  }, { passive: true });
  document.addEventListener('touchmove', e => { if (t && Math.hypot(e.touches[0].clientX - x0, e.touches[0].clientY - y0) > 10) cancel(); }, { passive: true });
  document.addEventListener('touchend', cancel); document.addEventListener('touchcancel', cancel);
  document.addEventListener('contextmenu', e => {
    const el = e.target.closest('[data-act="plOpen"]'); if (!el) return;
    e.preventDefault(); openPlMenu(el.dataset.id);
  });
})();
function openPlMenu(id) {
  const p = myPls.find(x => x.id === id); if (!p) return;
  state.current = null;
  $('#sheet').innerHTML = `<div class="grab"></div><div class="sort-sheet"><div class="sort-h">${esc(p.name)}</div>
    <button class="sort-opt" data-act="plPin" data-id="${esc(id)}"><span>${p.pin ? '取消置頂' : '置頂'}</span></button>
    <button class="sort-opt" data-act="plRemove" data-id="${esc(id)}"><span>移除</span></button></div>`;
  showSheet();
}
function closeSwipes(except) {
  document.querySelectorAll('.sw.open').forEach(el => { if (el !== except) el.classList.remove('open'); });
}
// 左滑顯示刪除（類似 iOS）
(() => {
  let row = null, fg = null, x0 = 0, y0 = 0, dx = 0, mode = null, base = 0;
  document.addEventListener('touchstart', e => {
    const f = e.target.closest('.sw-fg'); if (!f) { row = null; return; }
    fg = f; row = f.parentElement; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0; mode = null;
    base = row.classList.contains('open') ? -88 : 0;
    closeSwipes(row);
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!row) return;
    const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
    if (!mode) { if (Math.abs(mx) < 8 && Math.abs(my) < 8) return; mode = Math.abs(mx) > Math.abs(my) ? 'x' : 'y'; }
    if (mode !== 'x') return;
    e.preventDefault();
    dx = Math.min(0, Math.max(-120, base + mx));
    fg.style.transition = 'none'; fg.style.transform = `translateX(${dx}px)`;
  }, { passive: false });
  document.addEventListener('touchend', () => {
    if (!row || mode !== 'x') { row = null; return; }
    fg.style.transition = ''; fg.style.transform = '';
    row.classList.toggle('open', dx < -44);
    row.dataset.justSwiped = '1'; setTimeout(() => { if (row) delete row.dataset.justSwiped; }, 350);
    row = null;
  });
})();
function goBack() {
  if (!state.view) return;
  const y = baseSnap?.y || 0;
  state.view = null; render(); window.scrollTo(0, y);
}
// 順序：先是找歌聽的地方（首頁、清單），再是聽完的紀錄（演出者進度、已聽過）
const TAB_ORDER = ['search', 'playlists', 'artists', 'heard'];
// 每個 tab 記住自己停在哪：所在的頁面（例如某位演出者）、捲動位置、返回時要露出的上一頁
// 切到別的 tab 再切回來會回到原處；在目前的 tab 再點一次才回到該 tab 的最上層
const tabMem = {};
function switchTab(t) {
  state.searchFocus = false;
  if (t === state.tab) { state.view = null; window.scrollTo(0, 0); render(); return; }
  tabMem[state.tab] = { view: state.view, y: pageY(), snap: baseSnap, baseY };
  const m = tabMem[t];
  state.tab = t; state.view = m?.view || null;
  baseSnap = m?.snap || null; baseY = m?.baseY || 0; viewShown = !!state.view;
  render(); window.scrollTo(0, m?.y || 0);
}
// 左右滑手勢（整個畫面都能滑，不限邊緣）：
// - 在演出者頁／封存頁：往右滑返回上一頁，頁面跟著手指，底下露出上一頁
// - 在首頁／演出者／已聽過：往左滑到下一個分頁、往右滑到上一個分頁
// - 演出者列表的列上往左滑仍是「刪除」；可以左右捲動的區塊不觸發
(() => {
  let tok = 0, on = false, busy = false, mode = null, kind = '', x0 = 0, y0 = 0, dx = 0, lastX = 0, lastT = 0, vx = 0, under = null, startRow = null;
  const app = () => $('#app');
  const W = () => innerWidth;
  const ease = ms => `transform ${ms}ms cubic-bezier(.2,.8,.2,1), opacity ${ms}ms`;
  const later = (fn, ms) => { const k = ++tok; requestAnimationFrame(() => { if (k === tok) fn(); }); return k; };
  const paintBack = d => {
    app().style.transform = `translate3d(${d}px,0,0)`;
    if (under) { under.firstChild.style.transform = `translate3d(${(d - W()) * 0.3}px,0,0)`; under.lastChild.style.opacity = String(0.35 * (1 - d / W())); }
  };
  const tabIdx = () => TAB_ORDER.indexOf(state.tab);
  const paintTab = d => {
    const i = tabIdx(), edge = (d > 0 && i === 0) || (d < 0 && i === TAB_ORDER.length - 1);
    const v = edge ? d * 0.25 : d;                    // 第一個／最後一個分頁：有阻力
    app().style.transform = `translate3d(${v}px,0,0)`;
    app().style.opacity = String(1 - Math.min(0.5, Math.abs(v) / W() * 0.8));
  };
  const makeUnder = () => {
    under = document.createElement('div'); under.className = 'swipe-under';
    const pg = document.createElement('div');
    pg.className = baseSnap?.cls || 'app'; pg.innerHTML = baseSnap?.html || '';
    pg.style.marginTop = `-${baseSnap?.y || 0}px`;
    const dim = document.createElement('div'); dim.className = 'swipe-dim';
    under.append(pg, dim); document.body.appendChild(under);
    app().classList.add('swiping');
  };
  const reset = () => {
    const a = app(); a.style.transition = ''; a.style.transform = ''; a.style.opacity = ''; a.classList.remove('swiping');
    under?.remove(); under = null; busy = false;
  };
  const animate = (paint, to, done) => {
    const ms = Math.round(Math.max(160, Math.min(300, Math.abs(to - dx) / Math.max(0.7, Math.abs(vx)))));
    app().style.transition = ease(ms);
    if (under) { under.firstChild.style.transition = ease(ms); under.lastChild.style.transition = `opacity ${ms}ms`; }
    const k = later(() => paint(to));
    setTimeout(() => { if (k === tok) done(); }, ms + 30);
  };
  const scrollsX = el => {
    for (; el && el !== document.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
  };
  document.addEventListener('touchstart', e => {
    on = false;
    if (busy || e.touches.length > 1 || $('#sheet').classList.contains('show')) return;
    if (!state.view && state.tab === 'search' && state.searchFocus) return;
    if (e.target.closest('input,textarea,select') || scrollsX(e.target)) return;
    const t = e.touches[0];
    on = true; mode = null; kind = state.view ? 'back' : 'tab';
    x0 = lastX = t.clientX; y0 = t.clientY; lastT = performance.now(); dx = 0; vx = 0;
    startRow = e.target.closest('.sw');
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!on) return;
    const t = e.touches[0], mx = t.clientX - x0, my = t.clientY - y0;
    if (!mode) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      if (Math.abs(mx) < Math.abs(my) * 1.2) { on = false; return; }   // 上下捲動
      if (kind === 'back' && mx < 0) { on = false; return; }
      // 演出者列表的列：往左滑交給刪除；已打開的列往右滑是收起
      if (startRow && (mx < 0 || startRow.classList.contains('open'))) { on = false; return; }
      mode = 'x'; busy = true;
      if (kind === 'back') makeUnder();
      x0 = t.clientX - (mx > 0 ? 1 : -1);             // 從這裡開始跟手，不會一下跳 10px
    }
    e.preventDefault();
    const now = performance.now();
    vx = (t.clientX - lastX) / Math.max(1, now - lastT); lastX = t.clientX; lastT = now;
    dx = t.clientX - x0;
    app().style.transition = 'none';
    if (kind === 'back') { dx = Math.max(0, dx); paintBack(dx); } else paintTab(dx);
  }, { passive: false });
  const end = () => {
    if (!on || mode !== 'x') { on = false; return; }
    on = false;
    const fast = Math.abs(vx) > 0.45 && Math.abs(dx) > 24 && Math.sign(vx) === Math.sign(dx);
    if (kind === 'back') {
      if (dx > W() * 0.35 || (fast && dx > 0)) animate(paintBack, W(), () => {
        const y = baseSnap?.y || 0; state.view = null;
        app().style.transition = 'none'; app().style.transform = '';
        render(); window.scrollTo(0, y); reset();
      });
      else animate(paintBack, 0, reset);
      return;
    }
    const dir = dx < 0 ? 1 : -1, next = TAB_ORDER[tabIdx() + dir];
    if (next && (Math.abs(dx) > W() * 0.3 || fast)) {
      animate(paintTab, -dir * W(), () => {
        const a = app();
        a.style.transition = 'none';
        switchTab(next);
        a.style.transform = `translate3d(${dir * W() * 0.3}px,0,0)`; a.style.opacity = '0';
        void a.offsetHeight;
        a.style.transition = ease(240);
        const k = later(() => { a.style.transform = ''; a.style.opacity = ''; });
        setTimeout(() => { if (k === tok) reset(); }, 270);
      });
    } else animate(paintTab, 0, reset);
  };
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
})();
/* 演出者完整作品數的快取（只存在這台裝置），讓演出者列表不用點進去就能看到聽過百分比 */
try { localStorage.removeItem('heard.artistTotals'); } catch (e) {}
try { ['heard.artistTotals2', 'heard.artistTotals3'].forEach(k => localStorage.removeItem(k)); } catch (e) {}
const AT_KEY = 'heard.artistTotals4', AT_TTL = 12 * 36e5;   // 每 12 小時檢查一次有沒有新作品
// 用搜尋拼湊的進度可能不完整，6 小時後就重新用完整清單算
const atStale = c => !c || Date.now() - c.at > (c.src === 'search' ? 6 * 36e5 : AT_TTL);
const artistTotals = (() => { try { const t = JSON.parse(localStorage.getItem(AT_KEY)) || {}; Object.keys(t).forEach(k => { if (!t[k]?.keys?.length) delete t[k]; }); return t; } catch (e) { return {}; } })();
// v87：舊清單可能是用過期的分頁拼出來的（會漏專輯）；v88：舊清單把正常版和 Deluxe 版併成一張
// → 全部用新的專輯鍵重算，並標成需要重新檢查；背景每次打開只慢慢重抓幾位
if (!localStorage.getItem('heard.atRecheck89')) {
  Object.values(artistTotals).forEach(c => { c.at = 0; if (c.list?.length) c.keys = c.list.map(albumKey); });
  try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); localStorage.setItem('heard.atRecheck89', '1'); } catch (e) {}
}
// v102：以前翻頁遇到空頁就停，很多演出者的單曲和迷你專輯沒抓完 → 每一位（不管有沒有聽完）都標成要重新檢查。
// 重新檢查不受每次打開的名額限制，但一次只抓一位、每位之間隔 10 秒；被 Spotify 擋就等，下次打開 App 會接著做
// v103：再全部重新檢查一次，改成「專輯」「單曲」分開抓（合在一起抓時 Spotify 翻頁會漏）
if (!localStorage.getItem('heard.atRecheck103')) {
  Object.values(artistTotals).forEach(c => { c.rc = 1; });
  try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); localStorage.setItem('heard.atRecheck103', '1'); localStorage.setItem('heard.atRecheck102', '1'); } catch (e) {}
}
const needCheck = c => atStale(c) || !!c?.rc;
// 新作品提醒：重新抓到完整清單時，比上次多出來（而且還沒聽過）的作品；打開該演出者頁就清掉
const NW_KEY = 'heard.newWorks';
let newWorks = (() => { try { return JSON.parse(localStorage.getItem(NW_KEY)) || {}; } catch (e) { return {}; } })();
const saveNewWorks = () => { try { localStorage.setItem(NW_KEY, JSON.stringify(newWorks)); } catch (e) {} };
const newCount = name => (newWorks[norm(name)] || []).filter(k => !isDone(statusOf(k))).length;
function setArtistTotal(name, id, albums, img) {
  const prev = artistTotals[norm(name)];
  if (prev?.src === 'api' && !prev.rc && prev.list?.length && prev.id === id && (albums.src || 'api') === 'api') {
    const had = new Set(prev.list.map(a => a.spotifyId || a.id));
    const added = albums.filter(a => !had.has(a.spotifyId || a.id)).map(albumKey).filter(k => !isDone(statusOf(k)));
    if (added.length) {
      const n = norm(name), av = state.view?.type === 'artist' && norm(state.view.name) === n ? state.view : null;
      if (av) { av.newKeys = new Set([...(av.newKeys || []), ...added]); }   // 正在看這位：直接在頁面上標「新」
      else { newWorks[n] = [...new Set([...(newWorks[n] || []), ...added])]; saveNewWorks(); }
    }
  }
  // 搜尋拼出來的清單常常不完整：不能蓋掉完整清單，只把多找到的補進去
  if (albums.src === 'search' && prev?.list?.length && prev.id === id) {
    const have = new Set(prev.list.map(albumKey));
    albums = Object.assign([...prev.list, ...albums.filter(a => !have.has(albumKey(a)))], { src: prev.src });
  }
  // list：完整作品清單也存在手機上，打開演出者頁直接顯示、Spotify 限流時也看得到
  const list = albums.map(({ id: aid, spotifyId, title, artist, artistId, date, type, year, tracks, cover, kx }) => ({ id: aid, spotifyId, title, artist, artistId, date, type, year, tracks, cover, ...(kx ? { kx } : {}) }));
  artistTotals[norm(name)] = { id, keys: albums.map(albumKey), list, at: Date.now(), src: albums.src || 'api', img: img ?? (prev?.id === id ? prev?.img : '') ?? '',
    ...(albums.tot ? { tot: albums.tot } : {}) };
  try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); } catch (e) {}
}
// 演出者列表與演出者頁共用：同一位演出者用同一個 Spotify id、同一套算法，數字才會一致
function rowArtistId(name) {
  let id = '';
  Object.values(db.albums).forEach(a => { if (norm(a.artist) === norm(name) && a.artistId) id = a.artistId; });
  return id;
}
// 進度用「歌曲數」算：分母＝這位演出者所有專輯、單曲、迷你專輯的歌曲數加總，分子＝標記聽過（含封存）的那幾張的歌曲數
// 不知道歌曲數的（例如手動新增沒填）當 1 首算
function statsFor(name, discKeys) {
  const local = myAlbums().filter(a => norm(a.artist) === norm(name));
  const tk = new Map();
  (artistTotals[norm(name)]?.list || []).forEach(a => tk.set(albumKey(a), a.tracks || 0));
  local.forEach(a => { const k = albumKey(a); if (!tk.get(k)) tk.set(k, a.tracks || 0); });
  const n = k => tk.get(k) || 1;
  const all = [...new Set([...discKeys, ...local.map(albumKey)])];
  const total = all.reduce((t, k) => t + n(k), 0), heard = all.filter(k => isDone(statusOf(k))).reduce((t, k) => t + n(k), 0);
  // 沒全部聽完就不會顯示 100%（例如 999/1000 首）
  return { heard, total, pct: !total ? 0 : heard >= total ? 100 : Math.min(99, Math.round(heard / total * 100)) };
}
function artistProgress(name) {
  const c = artistTotals[norm(name)]; if (!c) return null;
  return statsFor(name, c.keys);
}
const atQueue = new Set(); let atRunning = 0, atRenderT = null, atDone = 0, atLimit = 60, atGap = 10000;
function queueArtistTotal(name, id) {
  const c = artistTotals[norm(name)];
  if (!spOn() || (c && !needCheck(c) && c.img !== undefined && !freshKeys.has(name))) return;
  if (!c?.keys?.length || c.rc) {           // 還沒有進度的排最前面，而且不受每次打開的名額限制
    if (atQueue.has(name) && atQueue.values().next().value === name) return;
    const rest = [...atQueue].filter(n => n !== name); atQueue.clear(); atQueue.add(name); rest.forEach(n => atQueue.add(n));
  } else if (atQueue.has(name)) return;
  else atQueue.add(name);
  pumpArtistTotals(id);
}
let pumpT = null;
const pumpLater = ms => { clearTimeout(pumpT); pumpT = setTimeout(pumpArtistTotals, ms); };   // 只留一個計時器，不會越排越多
async function pumpArtistTotals() {
  // 被擋過：最後一次被擋超過 30 分鐘才在背景試一位（成功就恢復，又被擋就再等 30 分鐘）
  const lastT = Math.max(spCool.artists?.lastT || 0, spCool.search?.lastT || 0);
  if (spBlocked() && Date.now() - lastT < 18e5) { pumpLater(18e5 - (Date.now() - lastT) + 1000); return; }
  if (spBlocked() && atRunning) return;
  const av = state.view?.type === 'artist' ? state.view : null;
  if (av && (av.loading || !av.albums)) { pumpLater(5000); return; }   // 演出者頁正在載入：背景先暫停，不跟它搶請求
  const cw = cooldownLeft('artists');
  if (cw) { pumpLater(cw * 1000 + 500); return; }
  const nextName = atQueue.values().next().value;
  const nc = artistTotals[norm(nextName)];
  if (atDone >= atLimit && nc?.keys?.length && !nc.rc) return;   // 名額只限制「已有進度、重新檢查」的
  if (discBusy) { pumpLater(atGap); return; }
  while (atRunning < 1 && atQueue.size) {
    atDone++;
    const name = atQueue.values().next().value; atQueue.delete(name); atRunning++;
    (async () => {
      try {
        const started = Date.now();
        const rid = rowArtistId(name);
        const id = isSpId(rid) ? rid : await resolveArtistId(name);
        if (freshKeys.has(name) && id) freshKeys.add(id);
        // 先用很省的方式問總數有沒有變；沒變就只更新檢查時間，有變（出新作品）才重抓整份
        const c0 = artistTotals[norm(name)];
        let albums = null;
        if (id && c0?.tot && c0.id === id && c0.src === 'api' && !c0.rc && !freshKeys.has(name) && await sameTotals(id, c0.tot)) {
          c0.at = Date.now(); try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); } catch (e) {}
        } else {
          // 總數變了（有新作品）就不能用快取的舊頁面，要直接向 Spotify 重抓
          const force = !!(id && c0?.tot && !freshKeys.has(id));
          if (force) freshKeys.add(id);
          try { albums = id ? await artistAlbums(id, null) : null; }   // 背景只用完整作品端點，不用搜尋拼湊
          finally { if (force) freshKeys.delete(id); }
        }
        if (freshKeys.has(name)) { freshKeys.delete(name); freshKeys.delete(id); freshKeys.delete(encodeURIComponent(name)); }
        const img = id ? await artistImage(id, name).catch(() => '') : '';
        // 如果這段時間使用者已經點進演出者頁更新過，就不要覆蓋
        if (albums?.length && !albums.incomplete && !((artistTotals[norm(name)]?.at || 0) > started)) setArtistTotal(name, id, albums, img);
      } catch (e) {}
      atRunning--;
      if (artRefresh) {
        artRefresh.done++;
        if (artRefresh.done >= artRefresh.total || (!atQueue.size && !atRunning)) {
          refreshLog.unshift({ tab: 'artists-bg', at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), ms: Date.now() - artRefresh.t0, n: artRefresh.total });
          toast(`已重新整理 ${artRefresh.total} 位演出者${artRefresh.skipped ? `（${artRefresh.skipped} 位一小時內已更新）` : ''}`); artRefresh = null;
        }
      }
      clearTimeout(atRenderT);
      atRenderT = setTimeout(() => { if (state.tab === 'artists' && !state.view && !state.current) render(); }, 400);
      if (!atQueue.size && !atRunning) atGap = 10000;
      setTimeout(pumpArtistTotals, atGap);
    })();
  }
}

// 演出者列表上的所有演出者名字（規則同 renderArtists）
function listedArtists() {
  const m = new Map();
  myAlbums().filter(a => a.status !== 'archived' && !isHiddenArtist(a.artist)).forEach(a => m.set(norm(a.artist), a.artist));
  followed.filter(f => !f.hidden).forEach(f => { if (!m.has(norm(f.name))) m.set(norm(f.name), f.name); });
  return [...m.values()];
}
// 下拉重新整理演出者列表：每位演出者都不用快取、重新向 Spotify 抓完整作品數
let artRefresh = null;                  // 下拉重整演出者的進度 { total, done }
const refreshLog = [];                  // 診斷用：最近幾次下拉重整花多久、結果
function refreshAllArtists() {
  if (!spOn() || spBlocked()) return 0;
  // 一小時內已經更新過的就不重抓，避免一直下拉把 Spotify 的請求額度用完（會被限流很久）
  const all = listedArtists();
  const names = all.filter(n => Date.now() - (artistTotals[norm(n)]?.at || 0) > 36e5);
  artRefresh = names.length ? { total: names.length, done: 0, t0: Date.now(), skipped: all.length - names.length } : null;
  names.forEach(n => { freshKeys.add(n); freshKeys.add(encodeURIComponent(n)); atQueue.add(n); });
  atLimit = atDone + names.length; atGap = 10000;
  pumpArtistTotals();
  return names.length;
}
// 演出者列表的篩選：'undone' 未聽完、'done' 已聽完（100%）、'' 全部；存在這台裝置
function artistDoneFilter() {
  try {
    const v = localStorage.getItem('heard.artistDone');
    if (v !== null) return v;
    return localStorage.getItem('heard.hideDoneArtists') === '1' ? 'undone' : '';   // 舊設定
  } catch (e) { return ''; }
}
function renderArtists(app) {
  const map = new Map();
  // 規則：封存的專輯不會讓演出者出現在演出者列表（但演出者已在列表時，封存仍算進進度）
  myAlbums().filter(a => a.status !== 'archived' && !isHiddenArtist(a.artist)).forEach(a => {
    const k = norm(a.artist);
    if (!map.has(k)) map.set(k, { id: '', name: a.artist, heard: [] });
    const g = map.get(k); if (a.artistId) g.id = a.artistId;   // 與 rowArtistId 規則相同
    g.heard.push(a);
  });
  followed.filter(f => !f.hidden).forEach(f => { const k = norm(f.name); if (!map.has(k)) map.set(k, { id: f.id || '', name: f.name, heard: [] }); else if (!map.get(k).id && f.id) map.get(k).id = f.id; });
  const all = [...map.values()];
  all.forEach(x => { x.pg = artistProgress(x.name); });
  const df = artistDoneFilter(), isDone100 = x => !!(x.pg && x.pg.pct >= 100);
  let list = df === 'undone' ? all.filter(x => !isDone100(x)) : df === 'done' ? all.filter(isDone100) : all;
  if (state.artQ) { const q = state.artQ.toLowerCase(); list = list.filter(x => x.name.toLowerCase().includes(q)); }
  const so = sortOf('artists'), sdef = ARTIST_SORTS[so.key];
  // 進度相同時，一律依筆畫由少到多（數字 → 英文 → 中文），不受反轉影響
  list.sort((a, b) => { const r = sdef.cmp(a, b); return r ? (so.desc ? -r : r) : colStroke.compare(a.name, b.name); });
  app.innerHTML = `
    <div class="home-head"><header class="top"><div><h1>演出者</h1>${all.length ? `<div class="sub">${all.length} 位演出者${artRefresh ? ` · 更新中 ${artRefresh.done}/${artRefresh.total}` : (() => { const n = all.filter(x => artistTotals[norm(x.name)]?.rc).length; return n && spOn() ? ` · 重新檢查作品中，剩 ${n} 位` : ''; })()}</div>` : ''}</div>${gearBtn()}</header></div>
    ${all.length ? `<div class="search-row" style="padding-bottom:10px"><div class="search">${I.search}<input id="aq" type="search" placeholder="在演出者裡搜尋" value="${esc(state.artQ)}"></div></div>` : ''}
    ${all.length ? `${chipBar('done', [['done', '已聽完'], ['undone', '未聽完']], df || null, 'margin-bottom:10px')}` : ''}
    ${all.length ? `<div class="row-between" style="margin-bottom:12px">
      <button class="sort-btn" data-act="sortMenu">${I.sort}<span>${sdef.label()}</span></button>
      <div style="display:flex;gap:6px">${viewBtn('artists', ' style="width:34px;height:34px"')}<button class="icon-btn" data-act="sortFlip" aria-label="反轉順序" style="width:34px;height:34px">${I.flip}</button></div>
    </div>` : ''}
    ${list.length && viewOf('artists') === 'grid' ? `<div class="grid small artist-grid">${list.map(x => {
      const ce = artistTotals[norm(x.name)], c = ce?.img || x.heard[0]?.cover || '', pg = x.pg;
      if (!pg || needCheck(ce) || ce.img === undefined) queueArtistTotal(x.name);
      return `<button class="acard" data-artist="${x.id}" data-name="${esc(x.name)}">
        <div class="acard-av">${c ? `<img loading="lazy" src="${esc(c)}" alt="">` : `<span>${esc(x.name[0])}</span>`}</div>
        <div class="acard-n">${newCount(x.name) ? '<i class="new-dot"></i>' : ''}${esc(x.name)}</div>
        <div class="acard-p${pg ? '' : ' muted'}">${pg ? `${pg.pct}%` : '—'}</div></button>`;
    }).join('')}</div>`
    : list.length ? `<div class="list">${list.map(x => {
      const c = artistTotals[norm(x.name)]?.img || x.heard[0]?.cover || '';
      const pg = x.pg;
      const ce = artistTotals[norm(x.name)];
      if (!pg || needCheck(ce) || ce.img === undefined) queueArtistTotal(x.name);
      return `<button class="li" data-artist="${x.id}" data-name="${esc(x.name)}">
        <div class="av">${c ? `<img src="${esc(c)}" alt="">` : esc(x.name[0])}</div>
        <div class="grow"><div class="row-between"><div class="name">${newCount(x.name) ? '<i class="new-dot"></i>' : ''}${esc(x.name)}</div><b class="pct${pg ? '' : ' muted'}">${pg ? pg.pct + '%' : '—'}</b></div>
          <div class="muted small">聽過 ${pg ? pg.heard : statsFor(x.name, []).heard} / ${pg ? pg.total : '—'} 首${newCount(x.name) ? ` · <span class="new-txt">${newCount(x.name)} 張新作品</span>` : ''}</div>
          <div class="bar"><i style="width:${pg ? pg.pct : 0}%"></i></div></div>
        <span class="muted">›</span></button>`;
    }).join('')}</div>`
    : state.artQ ? '<div class="empty">沒有符合的演出者</div>' : all.length ? `<div class="empty">${df === 'done' ? '還沒有聽完的演出者' : '所有演出者都聽完了'}</div>` : `<div class="empty"><b>還沒有演出者</b>標記第一張專輯後，演出者會出現在這裡</div>`}`;
  const aq = $('#aq'); if (aq) aq.oninput = e => { state.artQ = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#aq'); n.focus(); n.setSelectionRange(pos, pos); };
}

// 演出者頁的篩選標籤（未聽過、作品類型）所有演出者共用；存在手機上，關掉 App、結束背景後仍會記住
const AF_KEY = 'heard.artistFilter';
const loadArtistFilter = () => { try { return JSON.parse(localStorage.getItem(AF_KEY)) || {}; } catch (e) { return {}; } };
function saveArtistFilter(v) { try { localStorage.setItem(AF_KEY, JSON.stringify({ filter: v.filter || null, unheard: !!v.unheard })); } catch (e) {} }
try { localStorage.removeItem('heard.artistFilters'); } catch (e) {}
// 背景更新演出者作品：抓完整了才換掉畫面上的清單，失敗就保留手機上的
// 演出者頁下拉重整：只重抓這一位，不用快取，用完整作品端點（不用搜尋拼湊）
async function refreshOneArtist(v) {
  if (!spOn()) return '尚未連結 Spotify';
  const cw = cooldownLeft('artists');
  if (cw) return `Spotify 暫時限制請求，約 ${fmtWait(cw)}後再試`;
  if (!isSpId(v.id)) v.id = isSpId(artistTotals[norm(v.name)]?.id) ? artistTotals[norm(v.name)].id : await resolveArtistId(v.name);
  if (!v.id) return '在 Spotify 找不到這位演出者';
  const before = new Set(artistTotals[norm(v.name)]?.keys || []), hadList = before.size > 0;
  freshKeys.add(v.id);
  try {
    const list = await artistAlbums(v.id, null);
    if (list.incomplete || !list.length) return list.err || '沒有抓到作品';
    setArtistTotal(v.name, v.id, list);
    v.albums = remember(list); v.cached = true; v.err = '';
    const added = list.filter(a => !before.has(albumKey(a))).length;
    return hadList && added ? `新增 ${added} 張作品` : `已更新，共 ${list.length} 張`;
  } catch (e) { return e.message || '重新整理失敗'; }
  finally { freshKeys.delete(v.id); }
}
async function bgRefreshArtist(v) {
  v.loading = true;
  try {
    const list = await artistAlbums(v.id, null);
    if (list.length && !list.incomplete) { setArtistTotal(v.name, v.id, list); if (state.view === v) v.albums = remember(list); }
  } catch (e) {}
  v.loading = false;
  if (state.view === v && !$('#sheet.show')) render();
}
async function renderArtist(app) {
  const v = state.view;
  if (!('unheard' in v)) {
    const nk = newWorks[norm(v.name)];
    if (nk) { v.newKeys = new Set(nk); delete newWorks[norm(v.name)]; saveNewWorks(); }
    const f = loadArtistFilter();
    v.unheard = !!f.unheard; v.filter = RELEASES.some(r => r[0] === f.filter) ? f.filter : null;
  }
  const head = `<div class="backbar"><button class="back" data-act="back">${I.back}返回</button></div>`;
  const local = myAlbums().filter(a => norm(a.artist) === norm(v.name));
  const ac = artistTotals[norm(v.name)];
  if (!v.albums && !v.fresh && ac?.list?.length) {
    // 手機上有這位演出者的作品清單：直接顯示；過期了才在背景向 Spotify 更新（限流中就先不抓）
    v.albums = remember(ac.list.map(x => ({ ...x }))); v.cached = true;
    if (!isSpId(v.id) && isSpId(ac.id)) v.id = ac.id;
    artistLoads.unshift({ name: v.name, at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), from: 'cache', n: v.albums.length, age: Math.round((Date.now() - ac.at) / 60000) + ' 分鐘前' });
    artistLoads.length = Math.min(artistLoads.length, 8); saveLoads();
    if ((needCheck(ac) || ac.src === 'search') && spOn() && isSpId(v.id) && !spBlocked() && !cooldownLeft('artists')) bgRefreshArtist(v);
  }
  if (!v.albums) {
    v.fresh = false;
    app.innerHTML = `${head}<h2 style="margin:4px 0">${esc(v.name)}</h2><div class="spinner"></div>`;
    const done = list => {
      v.loading = false; v.albums = list; v.err = list.incomplete ? list.err : '';
      const cw = Math.min(cooldownLeft('artists'), cooldownLeft('search'));
      if (v.err && cw) setTimeout(() => { if (state.view === v) { delete v.albums; delete v.err; v.cached = false; render(); } }, cw * 1000 + 300);
    };
    const rec = { name: v.name, at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), idIn: v.id || '', id: '', n: null, err: '', step: '開始', t0: Date.now() };
    artistLoads.unshift(rec); artistLoads.length = Math.min(artistLoads.length, 8); saveLoads();
    try {
      if (!spOn()) { v.albums = []; rec.err = '未連結 Spotify'; }
      else {
        if (!isSpId(v.id)) { rec.step = '找演出者 id'; v.id = await resolveArtistId(v.name); }
        rec.id = v.id || ''; rec.step = '抓作品';
        if (!v.id) { v.albums = Object.assign([], { incomplete: true, err: '在 Spotify 找不到這位演出者' }); v.err = v.albums.err; rec.err = v.err; }
        else {
          v.loading = true;
          const list = await artistAlbums(v.id, v.name, part => {
            rec.n = part.length; rec.step = `抓作品（已 ${part.length} 張）`;
            if (state.view !== v) return;
            const first = !v.albums; v.albums = part;
            if (first || !$('#sheet.show')) render();
          });
          done(list); rec.n = list.length; rec.err = list.err || ''; rec.step = '完成';
        }
      }
    } catch (e) { done(Object.assign([], { incomplete: true, err: e.message || '載入失敗' })); rec.err = e.message || '載入失敗'; rec.step += '（失敗）'; }
    rec.sec = Math.round((Date.now() - rec.t0) / 1000); saveLoads();
    if (state.view !== v) return;
  }
  if (v.albums.length && !v.cached && !v.loading && !v.err) { setArtistTotal(v.name, v.id, v.albums); v.cached = true; }
  if (v.img === undefined && spOn() && isSpId(v.id) && !cooldownLeft('artists') && !cooldownLeft('search')) {
    v.img = artistTotals[norm(v.name)]?.img || null;
    artistImage(v.id, v.name).then(img => {
      v.img = img || '';
      if (img) { const c = artistTotals[norm(v.name)]; if (c) { c.img = img; try { localStorage.setItem(AT_KEY, JSON.stringify(artistTotals)); } catch (e) {} } }
      const av = state.view === v && $('.artist-hero .av');
      if (av && img) av.innerHTML = `<img src="${esc(img)}" alt="">`;
    }).catch(() => { v.img = ''; });
  }
  // 進度一律用跟演出者列表同一份資料（artistTotals）算，兩邊的進度條才會一樣；
  // 還沒有完整作品清單時才用目前頁面上抓到的作品
  // 跟演出者列表只用同一份資料：還沒有完整作品清單時，兩邊都顯示「—」
  const st = artistProgress(v.name);
  const keys = new Set(v.albums.map(albumKey));
  const own = remember([...v.albums, ...local.filter(a => !keys.has(albumKey(a)))]);
  const ARTIST_OPTS = RELEASES;
  const all = own.filter(a => inGroup(a, v.filter));
  const groups = v.filter ? [[v.filter, ARTIST_OPTS.find(o => o[0] === v.filter)[1]]] : RELEASES;
  // 上方的進度條不受篩選影響，永遠跟演出者列表一致（分類的進度看各區塊標題）
  const heard = st ? st.heard : statsFor(v.name, []).heard, totalN = st ? st.total : '—', pct = st ? st.pct : 0;
  const cover = v.img || all.find(a => a.cover)?.cover;
  app.innerHTML = `${head}
    <div class="artist-hero">
      <div class="av">${cover ? `<img src="${esc(cover)}" alt="">` : ''}</div>
      <div style="flex:1;min-width:0"><h2>${esc(v.name)}</h2>
        <div class="row-between"><span class="muted small">聽過 ${heard} / ${totalN} 首</span><b style="font-size:18px">${st ? pct + '%' : '—'}</b></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        ${(() => {   // 收藏：跟進度條刻意用不同樣式（綠色圓圈打勾＋白色文字，沒有進度條）
          if (!myPls.length || !spOn()) return '';
          const c = collectedFor(v.id), tn = st ? st.total : 0;
          return `<div class="coll">${I.collIc}<span>收藏 ${c ?? '—'} 首${c != null && tn ? ` · 佔 ${Math.min(100, Math.round(c / tn * 100))}%` : ''}</span></div>`;
        })()}
        ${(() => { const inList = inArtistList(v.name);
          return `<button class="follow-btn${inList ? ' on' : ''}" data-act="follow">${inList ? '已加入' : '加入'}</button>`; })()}
      </div>
    </div>
    ${chipBar('artist', ARTIST_OPTS, v.filter || null, 'margin-bottom:4px').replace('">', `"><button class="chip${v.unheard ? ' on' : ''}" data-act="unheardToggle">未聽過</button>`)}
    ${groups.map(([t, l]) => {
      const g = all.filter(a => inGroup(a, t));
      if (!g.length) return '';
      const h = g.filter(a => isDone(statusOf(albumKey(a)))).length;
      const shown = v.unheard ? g.filter(a => !isDone(statusOf(albumKey(a)))) : g;
      if (!shown.length) return '';
      return `<div class="section-h"><span>${l} · ${h}/${g.length}</span></div><div class="alist">${shown.map(a => albumRow(a)).join('')}</div>`;
    }).join('')}
    ${v.unheard && all.length && all.every(a => isDone(statusOf(albumKey(a)))) ? '<div class="empty">全部都聽過了</div>' : ''}
    ${v.loading ? '<div class="muted small" style="text-align:center;padding:14px 0">載入更多作品…</div>' : ''}
    ${v.err && all.length ? `<div class="empty" style="padding:18px 0">還有作品沒載入完<br><span class="small">${esc(v.err)}</span><br><button class="btn sm" style="margin-top:12px" data-act="artistRetry">重試</button></div>` : ''}
    ${!all.length ? (v.err ? `<div class="empty">載入失敗<br><span class="small">${esc(v.err)}</span><br><button class="btn sm" style="margin-top:12px" data-act="artistRetry">重試</button></div>`
      : v.filter ? '<div class="empty">這個分類沒有作品</div>' : `<div class="empty">Spotify 沒有回傳作品<br><button class="btn sm" style="margin-top:12px" data-act="artistRetry">重試</button></div>`) : ''}`;
}

/* ================= 專輯詳情 ================= */
// 總時長：1 小時 12 分 / 42 分 18 秒
function fmtTotal(ms) {
  const sec = Math.round(ms / 1000), h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s2 = sec % 60;
  return h ? `${h} 小時 ${m} 分` : `${m} 分 ${s2} 秒`;
}
let sheetOpenedAt = 0, sheetToken = 0;
function showSheet() {
  const s = $('#sheet');
  s.scrollTop = 0;
  if (s.classList.contains('show')) return;
  void s.offsetHeight;               // 先排版好內容，下一個畫格才開始滑入，避免第一格卡頓
  sheetOpenedAt = performance.now();
  const tk = ++sheetToken;
  const go = () => {
    if (tk !== sheetToken || s.classList.contains('show')) return;
    $('#scrim').classList.add('show'); s.classList.add('show');
  };
  requestAnimationFrame(go); setTimeout(go, 40);   // 背景分頁不跑 rAF 時的保險
}
// 等打開動畫結束後才做的事（避免動畫途中重排畫面）
function afterSheetOpen(fn) { setTimeout(fn, Math.max(0, 440 - (performance.now() - sheetOpenedAt))); }
function hideSheet() {
  sheetToken++;
  $('#scrim').classList.remove('show'); $('#sheet').classList.remove('show');
  state.current = null;
}
// 關閉選單；rerender=true 時等收回動畫結束才重畫底下頁面，避免收回途中畫面閃動
function closeSheet(rerender) { hideSheet(); if (rerender === true) setTimeout(render, 340); }

async function loadTracks(k) {
  const a = findAlbum(k); if (!a || a._tracks || a.manual) return;
  try {
    let t = [];
    if (spOn()) {
      if (!a.spotifyId) {           // 舊資料：補上 Spotify 的 id、封面與資訊
        const hit = await resolveAlbum(a);
        if (hit) {
          const upd = { spotifyId: hit.spotifyId, cover: hit.cover, artistId: hit.artistId, date: hit.date, year: hit.year || a.year, tracks: hit.tracks || a.tracks, type: hit.type };
          Object.assign(a, upd);
          const sv = seen.get(k); if (sv && sv !== a) Object.assign(sv, upd);
          if (db.albums[k]) { delete db.albums[k].appleUrl; touch(k); }
        }
      }
      if (a.spotifyId) t = await albumTracks(a.spotifyId);
    }
    const s = seen.get(k); if (s) s._tracks = t; else seen.set(k, { ...a, _tracks: t });
    if (state.current === k) afterSheetOpen(() => applyTracks(k));
    checkSaved(t);
  } catch (e) {
    const s = seen.get(k); if (s && !s._tracks) { s._tracks = []; if (state.current === k) afterSheetOpen(() => applyTracks(k)); }
  }
}
async function openAlbum(k) {
  if (!findAlbum(k)) return;
  state.current = k; renderSheet();
  // 封面通常已在列表載入過，直接開；還沒載入才稍等解碼（最多 80ms），避免滑到一半才解圖
  const img = $('#sheet .detail-cover img');
  if (img && !img.complete && img.decode) await Promise.race([img.decode().catch(() => {}), sleep(80)]);
  if (state.current !== k) return;
  showSheet(); loadTracks(k);
  const had = seen.get(k)?._tracks; if (had?.length) checkSaved(had);
}
function metaHTML(a, tracks) {
  const totalMs = (tracks || []).reduce((t, x) => t + (x.ms || 0), 0);
  const n = tracks?.length || a.tracks;
  return `${typeLabel(a.type)}${a.year ? ' · ' + a.year : ''}${n ? ' · ' + n + ' 首' : ''}${totalMs ? ' · ' + fmtTotal(totalMs) : tracks === undefined && !a.manual ? ' · <span class="muted">計算時長…</span>' : ''}`;
}
function tracksHTML(tracks) {
  const fmt = ms => ms ? `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}` : '';
  return (tracks || []).map(t => `<div${t.id ? ` data-tid="${t.id}"` : ''}><span>${t.n}</span><b style="flex:1;font-weight:400">${esc(t.name)}</b><i class="saved-ic${savedTracks.get(t.id) ? ' on' : ''}">${I.savedOn}</i><em class="muted small" style="font-style:normal">${fmt(t.ms)}</em></div>`).join('');
}
// 曲目載入完成：只更新資訊列與曲目區，面板其他部分（封面、按鈕）不重建
function applyTracks(k) {
  if (state.current !== k) return;
  const a = db.albums[k] || seen.get(k); if (!a) return;
  const tracks = seen.get(k)?._tracks;
  const m = $('#sheetMeta'); if (m) m.innerHTML = metaHTML(a, tracks);
  const img = $('#sheet .detail-cover img'); if (img && a.cover && img.getAttribute('src') !== a.cover) img.src = a.cover;
  const t = $('#sheetTracks');
  if (t && tracks?.length && !t.childElementCount) { t.innerHTML = tracksHTML(tracks); void t.offsetHeight; t.classList.add('in'); }
  paintSaved();
}

/* ---------- 收藏的歌曲：跟原生 Spotify 一樣，存在「已按讚的歌曲」或自己的歌單裡就打勾（只讀，不會改動 Spotify） ---------- */
const savedTracks = new Map();          // 歌曲 id → 是否已收藏
const PL_KEY = 'heard.plIndex';
let plIndex = (() => { try { return JSON.parse(localStorage.getItem(PL_KEY)) || { at: 0, pl: {} }; } catch (e) { return { at: 0, pl: {} }; } })();
let plSet = new Set(Object.values(plIndex.pl).flatMap(p => p.ids || []));
let plLoading = null;
function paintSaved() {
  document.querySelectorAll('#sheetTracks [data-tid]').forEach(r => r.querySelector('.saved-ic')?.classList.toggle('on', !!savedTracks.get(r.dataset.tid)));
}
// 自己建立或共同編輯的歌單（Spotify 只開放這些歌單的內容）；歌單沒變（snapshot 相同）就不重抓
function loadPlaylists(force) {
  if (plLoading) return plLoading;
  if (!/playlist-read-private/.test(spTok?.scope || '')) { libDiag.plErr = '權限不足：Spotify 沒有給 playlist-read-private'; return Promise.resolve(); }
  if (!force && Date.now() - plIndex.at < 10 * 60e3) return Promise.resolve();
  return plLoading = (async () => {
    const me = await sp('/me');
    const lists = [];
    for (let url = '/me/playlists?limit=50'; url && lists.length < 500;) {
      const j = await sp(url); lists.push(...(j?.items || []).filter(Boolean));
      url = j?.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
    }
    const next = {};
    for (const p of lists) {
      if (p.owner?.id !== me?.id && !p.collaborative) continue;
      const old = plIndex.pl[p.id];
      if (old && old.snap === p.snapshot_id) { next[p.id] = old; continue; }
      const ids = [];
      for (let url = `/playlists/${p.id}/items?limit=50`; url && ids.length < 5000;) {
        const j = await sp(url);
        (j?.items || []).forEach(it => { const tr = it?.item || it?.track; if (tr?.id) ids.push(tr.id); });
        url = j?.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
        await sleep(120);
      }
      next[p.id] = { snap: p.snapshot_id, ids };
    }
    plIndex = { at: Date.now(), pl: next };
    plSet = new Set(Object.values(next).flatMap(p => p.ids));
    try { localStorage.setItem(PL_KEY, JSON.stringify(plIndex)); } catch (e) {}
  })().catch(e => { libDiag.plErr = e.message; console.warn('playlists', e); }).finally(() => { plLoading = null; });
}
const libDiag = { checks: 0, saved: 0, err: '', skipped: '' };
async function checkSaved(tracks) {
  if (!spOn()) return;
  if (!hasLibScope()) { libDiag.skipped = '權限不足：需要重新連結 Spotify'; return; }
  libDiag.skipped = '';
  const ids = (tracks || []).map(t => t.id).filter(Boolean);
  if (!ids.length) return;
  const mark = () => { ids.forEach(id => { if (plSet.has(id)) savedTracks.set(id, true); }); paintSaved(); };
  mark();                                   // 先用已知的歌單資料
  try {
    for (let i = 0; i < ids.length; i += 40) {
      const part = ids.slice(i, i + 40);
      const r = await sp('/me/library/contains?uris=' + part.map(id => 'spotify:track:' + id).join(','));
      if (Array.isArray(r)) { part.forEach((id, n) => savedTracks.set(id, !!r[n] || plSet.has(id))); libDiag.checks++; libDiag.saved += r.filter(Boolean).length; libDiag.err = ''; }
      else libDiag.err = '回應格式不對：' + JSON.stringify(r).slice(0, 80);
    }
  } catch (e) { libDiag.err = e.message; }
  mark();
  await loadPlaylists();
  mark();
}
/* ================= 清單（使用者自己挑的 Spotify 清單） ================= */
// Spotify 開發模式只開放「自己建立或共同編輯」的清單內容；別人的清單（含 Spotify 做的）讀不到歌
const plTracksTotal = p => p?.tracks?.total ?? p?.items?.total ?? null;
const plImg = p => p?.images?.[p.images.length - 1]?.url || p?.images?.[0]?.url || '';
let meId = null;
const pinIc = '<svg class="pin-ic" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 2.5 21.5 8.5 19.4 9.3 15.9 12.8 16.4 18 14.8 19.6 10.6 15.4 4.6 21.4 2.6 21.4 2.6 19.4 8.6 13.4 4.4 9.2 6 7.6 11.2 8.1 14.7 4.6z"/></svg>';
function renderPlaylists(app) {
  let list = myPls.map((p, i) => ({ ...p, at: p.at || i + 1 }));
  if (state.plQ) { const q = state.plQ.toLowerCase(); list = list.filter(p => p.name.toLowerCase().includes(q)); }
  const so = sortOf('plists'), sdef = PLS_SORTS[so.key];
  // 置頂的排最上面（依置頂的先後），其餘照選的排序；相同時依筆畫
  list.sort((a, b) => {
    if (!!a.pin !== !!b.pin) return a.pin ? -1 : 1;
    if (a.pin) return a.pin - b.pin;
    const r = sdef.cmp(a, b); return r ? (so.desc ? -r : r) : colStroke.compare(a.name, b.name);
  });
  const sub = p => `${p.n != null ? p.n + ' 首' : '清單'}`;
  const add = `<button class="archive-link" data-act="plPick">${I.plus} 加入清單</button>`;
  app.innerHTML = `<div class="home-head"><header class="top"><div><h1>清單</h1>${myPls.length ? `<div class="sub">${myPls.length} 份清單</div>` : ''}</div>${gearBtn()}</header></div>
    ${!spOn() ? '<div class="empty"><b>先連結 Spotify</b>連結後就能把你的 Spotify 清單加進來</div>'
    : !myPls.length ? `<div class="empty"><b>還沒有加入清單</b>從你的 Spotify 清單裡挑想看的加進來</div>${add}`
    : `<div class="search-row" style="padding-bottom:10px"><div class="search">${I.search}<input id="pq" type="search" placeholder="在清單裡搜尋" value="${esc(state.plQ || '')}"></div></div>
      <div class="row-between" style="margin-bottom:12px">
        <button class="sort-btn" data-act="sortMenu">${I.sort}<span>${sdef.label()}</span></button>
        <div style="display:flex;gap:6px">${viewBtn('plists', ' style="width:34px;height:34px"')}<button class="icon-btn" data-act="sortFlip" aria-label="反轉順序" style="width:34px;height:34px">${I.flip}</button></div>
      </div>
      ${!list.length ? '<div class="empty">沒有符合的清單</div>'
      : viewOf('plists') === 'grid' ? `<div class="grid small artist-grid">${list.map(p => `<button class="acard" data-act="plOpen" data-id="${esc(p.id)}">
          <div class="acard-av sq">${p.img ? `<img loading="lazy" src="${esc(p.img)}" alt="">` : '<span>♪</span>'}</div>
          <div class="acard-n">${p.pin ? pinIc : ''}${esc(p.name)}</div><div class="acard-p muted">${sub(p)}</div></button>`).join('')}</div>`
      : `<div class="list">${list.map(p => `<button class="li" data-act="plOpen" data-id="${esc(p.id)}">
          <div class="av sq">${p.img ? `<img src="${esc(p.img)}" alt="">` : '♪'}</div>
          <div class="grow"><div class="name">${p.pin ? pinIc : ''}${esc(p.name)}</div><div class="muted small">${sub(p)}</div></div>
          <span class="muted">›</span></button>`).join('')}</div>`}
      ${add}`}`;
  const pq = $('#pq'); if (pq) pq.oninput = e => { state.plQ = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#pq'); n.focus(); n.setSelectionRange(pos, pos); };
}
async function openPlPicker() {
  state.current = null;
  const sh = $('#sheet');
  sh.innerHTML = '<div class="grab"></div><div class="sort-sheet"><div class="sort-h">加入清單</div><div class="spinner"></div></div>';
  showSheet();
  try {
    if (!meId) meId = (await sp('/me'))?.id || null;
    const lists = [];
    for (let url = '/me/playlists?limit=50'; url && lists.length < 300;) {
      const j = await sp(url); lists.push(...(j?.items || []).filter(Boolean));
      url = j?.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
    }
    state.plPick = lists;
    paintPlPicker();
  } catch (e) {
    if (sh.classList.contains('show')) sh.querySelector('.sort-sheet').innerHTML = `<div class="sort-h">加入清單</div><div class="empty">讀不到你的清單<br><span class="small">${esc(e.message)}</span></div>`;
  }
}
function paintPlPicker() {
  const sh = $('#sheet'); if (!sh.classList.contains('show') || !state.plPick) return;
  const added = new Set(myPls.map(p => p.id));
  const mine = p => p.owner?.id === meId || p.collaborative;
  const rows = state.plPick.map(p => {
    const ok = mine(p), on = added.has(p.id), n = plTracksTotal(p);
    return `<div class="pl-pick${ok ? '' : ' dim'}">
      <div class="av sq">${plImg(p) ? `<img src="${esc(plImg(p))}" alt="">` : '♪'}</div>
      <div class="grow"><div class="name">${esc(p.name)}</div><div class="muted small">${ok ? (n != null ? n + ' 首' : '') : 'Spotify 不開放讀取別人建立的清單'}</div></div>
      ${ok ? `<button class="follow-btn${on ? ' on' : ''}" data-act="plToggle" data-id="${esc(p.id)}">${on ? '已加入' : '加入'}</button>` : ''}
    </div>`;
  }).join('');
  sh.querySelector('.sort-sheet').innerHTML = `<div class="sort-h">加入清單</div>${rows || '<div class="empty">你的 Spotify 沒有清單</div>'}`;
}
function togglePl(id) {
  const i = myPls.findIndex(p => p.id === id);
  if (i >= 0) myPls.splice(i, 1);
  else { const p = state.plPick?.find(x => x.id === id); if (!p) return; myPls.push({ id: p.id, name: p.name, img: plImg(p), n: plTracksTotal(p), at: Date.now() }); }
  saveMyPls(); paintPlPicker(); setTimeout(syncPlArt, 1500);
  if (state.tab === 'playlists' && !state.view) render();
}
// 清單頁：一次只抓 50 首，捲到底才抓下一批（10,000 首的清單也不會一次打一堆請求）
async function loadPlPage(v, fresh) {
  if (v.loading || v.done) return;
  v.loading = true;
  const off = v.items.length, path = `/playlists/${v.id}/items?limit=50&offset=${off}`;
  try {
    if (fresh) { cache.delete(path); delete pcache[path]; }
    const j = await spCached(path);
    (j?.items || []).forEach(it => {
      const tr = it?.item || it?.track; if (!tr || tr.type === 'episode') return;
      const al = tr.album?.id ? fromSpotify(tr.album) : null;
      if (al) remember([al]);
      v.items.push({ i: v.items.length, id: tr.id || '', name: tr.name || '', artists: (tr.artists || []).map(a => a.name).join('、'), arr: (tr.artists || []).map(a => a.name).filter(Boolean), ms: tr.duration_ms || 0,
        album: tr.album?.name || '', added: Date.parse(it.added_at || '') || 0, cover: al?.cover || '', key: al ? albumKey(al) : '' });
    });
    if (j?.total != null) v.total = j.total;
    v.done = !j?.next || !(j?.items || []).length;
    v.err = '';
    const p = myPls.find(x => x.id === v.id);
    if (p && v.total != null && p.n !== v.total) { p.n = v.total; saveMyPls(); }
  } catch (e) { v.err = e.message || '載入失敗'; }
  v.loading = false;
  plData[v.id] = { items: v.items, total: v.total, done: v.done };
  if (state.view === v && !$('#sheet.show') && !v.all) render();
}
// 這次打開 App 期間抓過的清單內容（換頁回來不用重抓）
const plData = {};
// 要排序就得先有整份清單：一批一批抓完（每批之間隔 0.5 秒，避免被 Spotify 限流），每 5 批更新一次畫面
async function loadPlAll(v) {
  if (v.all || v.done) return;
  v.all = true;
  for (let n = 1; !v.done && !v.err && state.view === v; n++) {
    await loadPlPage(v);
    if (state.plStats === v) paintPlStats(v);
    if (n % 5 === 0 && state.view === v && !$('#sheet.show')) render();
    if (!v.done) await sleep(500);
  }
  v.all = false;
  if (state.plStats === v) paintPlStats(v);
  if (state.view === v && !$('#sheet.show')) render();
}
// 演出者統計：整份清單裡每位演出者有幾首、佔幾 %，列最多的前 20 名
// 合作的歌（好幾位演出者）每一位都各算一首，所以百分比加起來可能超過 100%
function openPlStats(v) {
  state.current = null; state.plStats = v;
  $('#sheet').innerHTML = '<div class="grab"></div><div class="sort-sheet" id="plStats"></div>';
  paintPlStats(v); showSheet();
  if (!v.done && !v.all && spOn()) loadPlAll(v);
}
function paintPlStats(v) {
  const el = $('#plStats'); if (!el) return;   // 面板換成別的內容就不畫
  if (!v.done) {
    el.innerHTML = `<div class="sort-h">演出者統計</div>${v.err ? `<div class="empty">載入失敗<br><span class="small">${esc(v.err)}</span></div>`
      : `<div class="muted small" style="padding:4px 0 12px">要先載入整份清單才能統計（${v.items.length} / ${v.total ?? '—'} 首）…</div><div class="spinner"></div>`}`;
    return;
  }
  const total = v.items.length, m = new Map();
  v.items.forEach(t => (t.arr?.length ? t.arr : [t.artists || '未知']).forEach(a => m.set(a, (m.get(a) || 0) + 1)));
  const top = [...m.entries()].sort((a, b) => b[1] - a[1] || colStroke.compare(a[0], b[0])).slice(0, 20);
  const max = top[0]?.[1] || 1;
  const pct = n => { const x = n / total * 100; return x >= 10 ? Math.round(x) : x.toFixed(1).replace(/\.0$/, ''); };
  el.innerHTML = `<div class="sort-h">演出者統計</div>
    <div class="muted small" style="padding:0 0 8px">共 ${total} 首 · ${m.size} 位演出者</div>
    ${top.map(([a, n], i) => `<div class="pls-row"><span class="pls-no">${i + 1}</span>
      <div class="grow"><div class="row-between"><span class="pls-name">${esc(a)}</span><span class="pls-n">${n} 首 · <b>${pct(n)}%</b></span></div>
      <div class="mon-b"><i style="width:${n / max * 100}%"></i></div></div></div>`).join('') || '<div class="empty">這份清單沒有歌</div>'}`;
}
async function refreshPlaylist(v) {
  if (!spOn()) return '尚未連結 Spotify';
  for (let o = 0; o < v.items.length + 50; o += 50) { const p = `/playlists/${v.id}/items?limit=50&offset=${o}`; cache.delete(p); delete pcache[p]; }
  v.items = []; v.done = false; v.total = null; delete plData[v.id];
  if (plArt[v.id]) { plArt[v.id].at = 0; plArt[v.id].snap = null; plArt[v.id].got = 0; setTimeout(syncPlArt, 3000); }
  await loadPlPage(v, true);
  return v.err || '清單已更新';
}
try { localStorage.removeItem('heard.plUnheard'); } catch (e) {}
function renderPlaylist(app) {
  const v = state.view, p = myPls.find(x => x.id === v.id) || { name: v.name || '清單' };
  if (!v.items) { const c = plData[v.id]; if (c) Object.assign(v, { items: c.items, total: c.total, done: c.done }); else { v.items = []; if (spOn()) loadPlPage(v); } }
  // 排序要整份清單：才在背景一批一批抓完（每批間隔 0.5 秒）；平常捲到底才抓下一批
  const so = sortOf('playlists'), sdef = PL_SORTS[so.key], sorted = so.key !== 'custom';
  if (sorted && !v.done && !v.loading && !v.all && !v.err && spOn() && v.items.length) loadPlAll(v);
  let list = !sorted ? (so.desc ? [...v.items].reverse() : v.items)
    : [...v.items].sort((a, b) => { const r = sdef.cmp(a, b) || colStroke.compare(a.name, b.name) || a.i - b.i; return so.desc ? -r : r; });
  const fmt = ms => ms ? `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}` : '';
  const acts = (k, s) => `${s !== 'heard' ? `<button class="mini ${s === 'archived' ? 'arch' : ''}" data-arch="${esc(k)}" aria-label="封存">${I.archive}</button>` : ''}
      <button class="mini ${s === 'heard' ? 'heard' : ''}" data-heard="${esc(k)}" aria-label="已聽過">${I.check}</button>`;
  const grid = viewOf('pltracks') === 'grid';
  app.innerHTML = `<div class="backbar"><button class="back" data-act="back">${I.back}返回</button></div>
    <div class="artist-hero">
      <div class="av sq">${p.img ? `<img src="${esc(p.img)}" alt="">` : ''}</div>
      <div style="flex:1;min-width:0"><h2>${p.pin ? `<span class="pin-h" aria-label="已置頂">${pinIc}</span>` : ''}${esc(p.name)}</h2>
        <div class="muted small">${v.total ?? p.n ?? '—'} 首</div>
        <div style="display:flex;gap:8px;align-items:center"><button class="follow-btn on" data-act="plRemove" data-id="${esc(v.id)}">已加入</button>
          <button class="sub-link pl-stats" data-act="plStats">演出者統計 ›</button></div>
      </div>
    </div>
    ${v.items.length ? `<div class="row-between" style="margin:8px 0 12px">
      <button class="sort-btn" data-act="sortMenu">${I.sort}<span>${sdef.label()}</span></button>
      <div style="display:flex;gap:6px">${viewBtn('pltracks', ' style="width:34px;height:34px"')}<button class="icon-btn" data-act="sortFlip" aria-label="反轉順序" style="width:34px;height:34px">${I.flip}</button></div>
    </div>` : ''}
    ${sorted && !v.done && !v.err ? `<div class="muted small" style="padding:0 0 10px">正在載入整份清單（${v.items.length} / ${v.total ?? '—'} 首）…</div>` : ''}
    ${grid ? `<div class="grid small">${list.map(t => { const s = t.key ? statusOf(t.key) : null;
      return `<div class="card${s === 'archived' ? ' is-arch' : ''}"${t.key ? ` data-open="${esc(t.key)}"` : ''}>
        <div class="cover">${t.cover ? `<img loading="lazy" src="${esc(t.cover)}" alt="">` : '<div class="ph">♪</div>'}${t.key ? `<div class="acts">${acts(t.key, s)}</div>` : ''}</div>
        <div class="t">${esc(t.name)}</div><div class="a">${esc(t.artists)}</div></div>`; }).join('')}</div>`
    : `<div class="alist">${list.map((t, n) => { const s = t.key ? statusOf(t.key) : null;
      return `<div class="arow${s === 'archived' ? ' is-arch' : ''}"${t.key ? ` data-open="${esc(t.key)}"` : ''}>
        <span class="arow-no">${n + 1}</span>
        <div class="arow-cover">${t.cover ? `<img loading="lazy" src="${esc(t.cover)}" alt="">` : '<div class="ph" style="font-size:20px">♪</div>'}</div>
        <div class="arow-main"><div class="arow-t">${esc(t.name)}</div><div class="arow-a">${esc(t.artists)}</div>
          <div class="arow-m">${esc(t.album || '')}${t.ms ? (t.album ? ' · ' : '') + fmt(t.ms) : ''}</div></div>
        ${t.key ? `<div class="arow-acts">${acts(t.key, s)}</div>` : ''}
      </div>`; }).join('')}</div>`}
    ${v.loading && !v.items.length ? '<div class="spinner"></div>' : ''}
    ${v.err ? `<div class="empty" style="padding:18px 0">${v.items.length ? '還有歌沒載入完' : '載入失敗'}<br><span class="small">${esc(v.err)}</span><br><button class="btn sm" style="margin-top:12px" data-act="plMore">重試</button></div>`
      : !v.done && v.items.length && !sorted ? '<div id="plMore" class="muted small" style="text-align:center;padding:14px 0">載入更多歌曲…</div>' : ''}
    ${v.done && !v.items.length ? '<div class="empty">這份清單沒有歌</div>' : ''}`;
  const more = $('#plMore');
  if (more && !v.loading) new IntersectionObserver((es, ob) => { if (es.some(e => e.isIntersecting)) { ob.disconnect(); loadPlPage(v); } }, { rootMargin: '400px' }).observe(more);
}

function renderSheet() {
  const k = state.current; const saved = db.albums[k]; const a = saved || seen.get(k); if (!a) return;
  const keepImg = $('#sheet .detail-cover img');
  const keepTop = $('#sheet').scrollTop;
  queueMicrotask(() => {
    const ph = $('#sheet .detail-cover img');
    if (keepImg && ph && keepImg.src === ph.src && keepImg !== ph) ph.replaceWith(keepImg);
    $('#sheet').scrollTop = keepTop;
  });
  const st = saved?.status || null;
  const tracks = seen.get(k)?._tracks;
  $('#sheet').innerHTML = `<div class="grab"></div><div class="detail">
    ${state.npKey === k && state.sp.np ? `<div style="text-align:center;margin:-4px 0 10px" class="small muted">${state.sp.np.playing ? '<span class="eq"><i></i><i></i><i></i></span>正在播放' : '⏸ 暫停中'}：${esc(state.sp.np.track)}</div>` : ''}
    <div class="detail-cover${st === 'archived' ? ' is-arch' : ''}">${a.cover ? `<img src="${esc(a.cover)}" alt="">` : '<div class="ph" style="font-size:60px">♪</div>'}</div>
    <h2>${esc(a.title)}</h2>
    <div class="by"><button data-artist="${a.artistId || ''}" data-name="${esc(a.artist)}" style="color:inherit;font-weight:inherit">${esc(a.artist)} ›</button></div>
    <div class="meta" id="sheetMeta">${metaHTML(a, tracks)}</div>
    <div class="two">
      <button class="big-btn ${st === 'archived' ? 'arch' : ''}" data-arch="${esc(k)}">${st === 'archived' ? I.archiveOn : I.archive} ${st === 'archived' ? '已封存' : '封存'}</button>
      <button class="big-btn ${st === 'heard' ? 'heard' : st === 'archived' ? '' : 'solid'}" data-heard="${esc(k)}">${I.check} ${st === 'heard' ? '已聽過' : '標記已聽過'}</button>
    </div>
    <div class="tracks${tracks?.length ? ' in' : ''}" id="sheetTracks">${tracksHTML(tracks)}</div>
  </div>`;
}

/* ================= 設定選單 ================= */
function openMenu() {
  state.current = null;
  const L = state.login;
  const syncBlock = !syncOn() ? '<div class="muted small">尚未設定雲端同步（見 SETUP.md）</div>'
    : !sb ? '<div class="spinner sm"></div>'
    : sbUser ? `<div class="panel"><div class="row-between"><div><b>${esc(sbUser.email)}</b>
        <div class="muted small">${syncing ? '同步中…' : state.syncErr ? '同步失敗：' + esc(state.syncErr) : db.lastSync ? '上次同步 ' + new Date(db.lastSync).toLocaleString('zh-TW', { hour12: false }) : '尚未同步'}</div></div>
        <button class="btn sm" data-act="syncNow">立即同步</button></div>
        <div style="margin-top:10px"><button class="btn sm" data-act="logout">登出</button></div></div>`
    : `<div class="panel"><div class="small muted">登入後，手機和電腦會自動同步。第一次使用請按「註冊」，之後每台裝置都用同一組帳密登入。</div>
        <form id="loginForm" method="post" action="#" style="margin-top:8px">
          <input id="email" name="username" type="email" autocomplete="username" inputmode="email" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Email" value="${esc(L.email || '')}" required>
          <input id="pw" name="password" type="password" autocomplete="current-password" placeholder="密碼（至少 6 個字）" minlength="6" required style="margin-top:8px">
          <div class="btn-row"><button class="btn" type="submit" name="signup">註冊</button><button class="btn primary" type="submit">登入</button></div>
        </form>
        ${L.err ? `<div class="err">${esc(L.err)}</div>` : ''}</div>`;
  const spBlock = !CFG.SPOTIFY_CLIENT_ID ? '<div class="muted small">尚未設定 Spotify（見 SETUP.md）</div>'
    : spOn() ? `<div class="panel row-between"><span>✓ 已連結 Spotify</span><button class="btn sm" data-act="spLogout">中斷連結</button></div>
      ${missingScopes().length ? '<button class="btn sm primary" style="margin-top:10px" data-act="spLogin">重新連結 Spotify 以顯示收藏的歌曲</button>' : ''}
      <button class="btn sm" style="margin-top:10px" data-act="copyDiag">複製診斷資料</button><div class="muted small" style="margin-top:8px">版本 ${APP_VER}</div>
      <details class="diag"><summary>連線診斷（最近 ${spLog.length} 次請求）</summary>${spLog.map(x => `<div class="diag-row ${x.ok ? '' : 'bad'}">
        <span>${new Date(x.t).toLocaleTimeString('zh-TW', { hour12: false })}</span><code>${esc(decodeURIComponent(x.path).slice(0, 90))}</code><b>${esc(x.info)}</b></div>`).join('') || '<div class="muted small">還沒有紀錄</div>'}</details>`
    : `<button class="btn primary" data-act="spLogin">連結 Spotify</button>`;
  $('#sheet').innerHTML = `<div class="grab"></div>
    <h2 style="margin:0">設定</h2>
    <div class="menu-h">雲端同步</div>${syncBlock}
    <div class="menu-h">SPOTIFY</div>${spBlock}
    <div class="menu-h">資料</div>
    <div class="list">
      <button class="li" data-act="archive"><div class="grow"><div class="name">已封存的專輯</div><div class="muted small">${archiveCount()} 張 · 封存的專輯在演出者進度中算作已聽過</div></div></button>
      <button class="li" data-act="manual"><div class="grow"><div class="name">手動新增專輯</div><div class="muted small">搜不到的獨立發行或實體 CD</div></div></button>
      <button class="li" data-act="export"><div class="grow"><div class="name">匯出備份</div><div class="muted small">下載 JSON 檔</div></div></button>
      <button class="li" data-act="import"><div class="grow"><div class="name">匯入備份</div><div class="muted small">合併到目前的資料</div></div></button>
    </div>
`;
  showSheet();
  const lf = $('#loginForm'); if (lf) lf.onsubmit = async e => {
    e.preventDefault(); L.err = '';
    const signup = e.submitter?.name === 'signup';
    if (signup) $('#pw').setAttribute('autocomplete', 'new-password');
    L.email = $('#email').value.trim();
    const cred = { email: L.email, password: $('#pw').value };
    e.submitter && (e.submitter.disabled = true);
    const { data, error } = signup ? await sb.auth.signUp(cred) : await sb.auth.signInWithPassword(cred);
    if (error) {
      L.err = /invalid login/i.test(error.message) ? 'Email 或密碼錯誤（還沒註冊的話請先按「註冊」）'
        : /already registered/i.test(error.message) ? '這個 Email 已經註冊過了，請直接按「登入」' : error.message;
      return openMenu();
    }
    if (!data.session) { L.err = '註冊成功，但需要先到信箱點確認信。若不想收信，請到 Supabase 關閉 Confirm email。'; return openMenu(); }
    sbUser = data.user; state.login = {};
    Object.keys(db.albums).forEach(k => db.dirty[k] = 1); // 第一次登入：把本機全部推上去
    if (recentSearchesAt) db.dirty[META_RS] = 1;
    if (followedAt) db.dirty[META_FA] = 1;
    if (myPlsAt) db.dirty[META_PL] = 1;
    Object.keys(db.deleted).forEach(k => db.dirty[k] = 1);
    save(); toast('✓ 已登入，開始同步'); openMenu(); await syncNow(); if ($('#sheet').classList.contains('show')) openMenu();
  };
}
function openManual() {
  state.current = null;
  $('#sheet').innerHTML = `<div class="grab"></div>
    <h2 style="margin:0 0 4px">手動新增</h2><div class="muted small">搜不到的專輯（獨立發行、實體 CD…）可以自己加</div>
    <form id="mform">
      <div class="field"><label>演出者 *</label><input name="artist" required></div>
      <div class="field"><label>專輯名稱 *</label><input name="title" required></div>
      <div class="field" style="display:flex;gap:10px">
        <div style="flex:1"><label>類型</label><select name="type"><option value="Album">專輯</option><option value="EP">EP</option><option value="Single">單曲</option></select></div>
        <div style="flex:1"><label>年份</label><input name="year" inputmode="numeric" maxlength="4"></div>
      </div>
      <div class="field"><label>封面圖片網址（選填）</label><input name="cover" type="url"></div>
      <div class="two"><button class="big-btn solid" type="submit">${I.plus} 加入</button></div>
    </form>`;
  showSheet();
  $('#mform').onsubmit = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const a = { id: 'm' + Date.now(), title: f.title.trim(), artist: f.artist.trim(), artistId: '', type: f.type, year: f.year, cover: f.cover, tracks: 0, manual: true };
    const k = albumKey(a);
    if (db.albums[k]) return toast('這張已經在清單裡了');
    seen.set(k, a); setStatus(k, 'heard'); closeSheet(true); toast('✓ 已加入');
  };
}
function exportData() {
  const blob = new Blob([JSON.stringify({ albums: db.albums, settings: db.settings }, null, 2)], { type: 'application/json' });
  const u = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = u; a.download = `heard-backup-${new Date().toISOString().slice(0, 10)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}
$('#importFile').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const d = JSON.parse(await f.text()); let n = 0;
    Object.values(d.albums || {}).forEach(a => {
      const k = albumKey(a); if (db.albums[k]) return;
      db.albums[k] = { status: 'heard', ...a, updatedAt: Date.now() }; db.dirty[k] = 1; n++;
    });
    save(); scheduleSync(); closeSheet(true); toast(`匯入 ${n} 張新專輯`);
  } catch (err) { toast('檔案格式不正確'); }
  e.target.value = '';
};

/* ================= 事件 ================= */
document.addEventListener('click', async e => {
  if (Date.now() - lpFired < 700 && e.target.closest('[data-act="plOpen"]')) { e.preventDefault(); return; }
  const swRow = e.target.closest('.sw');
  if (swRow && !e.target.closest('.sw-del') && (swRow.dataset.justSwiped || swRow.classList.contains('open'))) { swRow.classList.remove('open'); return; }
  if (!swRow) closeSwipes();
  const rm = e.target.closest('[data-rmrecent]');
  if (rm) { e.stopPropagation(); recentSearches.splice(+rm.dataset.rmrecent, 1); saveRecentSearches(); return updateSearchBody(); }
  // 從搜尋結果或最近搜尋點開的，記到最近搜尋
  if (state.tab === 'search' && !state.view && e.target.closest('#sres') && (state.results || e.target.closest('[data-rs]'))) {
    const op = e.target.closest('[data-open]'), ar = e.target.closest('[data-name]');
    const onBtn = e.target.closest('[data-heard],[data-arch]');
    if (op && !onBtn) { const a = findAlbum(op.dataset.open); if (a) { const { _tracks, ...clean } = a; addRecentSearch({ type: 'album', key: op.dataset.open, album: clean }); } }
    else if (ar && !op) addRecentSearch({ type: 'artist', name: ar.dataset.name, artistId: ar.dataset.artist, img: ar.querySelector('img')?.getAttribute('src') || '' });
  }
  const del = e.target.closest('[data-delartist]');
  if (del) return deleteArtist(del.dataset.delartist);
  const t = e.target.closest('[data-heard],[data-arch],[data-open],[data-name],[data-tab],[data-f],[data-sort],[data-view],[data-act]');
  if (!t) return;
  const d = t.dataset;
  if (d.heard !== undefined) { e.stopPropagation(); return toggle(d.heard, 'heard'); }
  if (d.arch !== undefined) { e.stopPropagation(); return toggle(d.arch, 'archived'); }
  if (d.open !== undefined) return openAlbum(d.open);
  if (d.name !== undefined) {
    if ($('#sheet').classList.contains('show')) hideSheet();
    state.view = { type: 'artist', id: d.artist || '', name: d.name }; window.scrollTo(0, 0); return render();
  }
  if (d.tab) {
    if (d.tab === state.tab && d.tab === 'search' && !state.view) { state.results = null; state.q = ''; }
    return switchTab(d.tab);
  }
  if (d.f) {
    const v = d.v || null;
    if (d.f === 'done') { try { localStorage.setItem('heard.artistDone', v || ''); } catch (e) {} return render(); }
    if (d.f === 'lib') {
      if (libSt() === 'archived') state.archFilter = v;
      else { state.libFilter = v; try { v ? localStorage.setItem('heard.libFilter', v) : localStorage.removeItem('heard.libFilter'); } catch (e) {} }   // 已聽過的標籤：關掉 App 後仍記得
    }
    else if (d.f === 'artist') { state.view.filter = v; saveArtistFilter(state.view); }
    else if (d.f === 'search') {
      state.sf = v;
      const need = v === 'artist' ? 'artist' : 'album';
      if (state.results && state.resKind !== need && state.q) { render(); return doSearch(state.q); }
    }
    return render();
  }
  if (d.view) { db.settings.view ??= {}; db.settings.view[state.tab] = d.view; save(); return render(); }
  if (d.sort) { setSort(libSt(), d.sort); hideSheet(); window.scrollTo(0, 0); return render(); }
  switch (d.act) {
    case 'back': return goBack();
    case 'clear': state.results = null; state.q = ''; return render();
    case 'menu': return openMenu();
    case 'copyDiag': {
      const txt = JSON.stringify({ v: 'diag3', app: APP_VER, artists: Object.entries(artistTotals).map(([k, c]) => `${k}｜${c.src}｜${c.list?.length ?? c.keys.length}｜${Math.round((Date.now() - c.at) / 36e5)}h`), client: (CFG.SPOTIFY_CLIENT_ID || '').slice(0, 6), disc: discStats, scrolled: document.documentElement.classList.contains('scrolled'), y: pageY(), now: new Date().toISOString(), cool: Object.fromEntries(Object.entries(spCool).map(([k, x]) => [k, { left: cooldownLeft(k), strikes: x.strikes, last: x.last }])),
        tokenExpIn: spTok ? Math.round((spTok.exp - Date.now()) / 1000) : null, scopes: SP_SCOPES, granted: spTok?.scope ?? '(未記錄，需重新連結)',
        lib: { ...libDiag, playlists: Object.keys(plIndex.pl).length, plTracks: plSet.size, plAt: plIndex.at ? new Date(plIndex.at).toLocaleString('zh-TW', { hour12: false }) : null }, refresh: refreshLog, artistLoads,
        log: spLog.map(x => ({ t: new Date(x.t).toLocaleTimeString('zh-TW', { hour12: false }), p: decodeURIComponent(x.path).slice(0, 120), ok: x.ok, i: x.info })) }, null, 1);
      try { await navigator.clipboard.writeText(txt); toast('已複製，貼給 Claude 就好'); }
      catch (err) { const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('已複製，貼給 Claude 就好'); }
      return;
    }
    case 'doneFilter': { try { localStorage.setItem('heard.artistDone', d.v || ''); } catch (e) {} return render(); }
    case 'follow': {
      const v = state.view; if (!v) return;
      // 已加入 → 移除（一定先跳確認）：只從演出者列表拿掉，已聽過／封存的標記全部保留
      if (inArtistList(v.name)) {
        ask({ title: `移除「${v.name}」？`, msg: '會從演出者列表移除，已聽過和封存的標記會保留。', ok: '移除', cancel: '取消' })
          .then(ok => { if (!ok) return; setFollow(v.name, isSpId(v.id) ? v.id : '', false); render(); toast(`已移除「${v.name}」`); });
        return;
      }
      setFollow(v.name, isSpId(v.id) ? v.id : '', true); toast(`已加入「${v.name}」`);
      return render();
    }
    case 'unheardToggle': if (state.view) { state.view.unheard = !state.view.unheard; saveArtistFilter(state.view); } return render();
    case 'artistRetry': if (state.view) { delete state.view.albums; delete state.view.err; state.view.cached = false; state.view.fresh = true; } return render();
    case 'searchCancel': return endSearch();
    case 'clearRecent': recentSearches = []; saveRecentSearches(); return updateSearchBody();
    case 'viewToggle': { const st = d.st; db.settings.view ??= {}; db.settings.view[st] = viewOf(st) === 'list' ? 'grid' : 'list'; save(); return render(); }
    case 'archive': hideSheet(); state.archQ = ''; state.archFilter = null; state.view = { type: 'archive' }; window.scrollTo(0, 0); return render();
    case 'sortMenu': return openSortMenu();
    case 'months': return openMonths();
    case 'plPick': if (!spOn()) return toast('請先連結 Spotify'); return openPlPicker();
    case 'plToggle': return togglePl(d.id);
    case 'plStats': if (state.view?.type === 'playlist') openPlStats(state.view); return;
    case 'plOpen': { const p = myPls.find(x => x.id === d.id); if (!p) return; state.view = { type: 'playlist', id: p.id, name: p.name }; window.scrollTo(0, 0); return render(); }
    case 'plMore': if (state.view?.type === 'playlist') { state.view.err = ''; loadPlAll(state.view); render(); } return;
    case 'plPin': {
      const p = myPls.find(x => x.id === d.id); if (!p) return;
      p.pin = p.pin ? 0 : Date.now(); saveMyPls(); toast(p.pin ? `已置頂「${p.name}」` : `已取消置頂「${p.name}」`);
      if ($('#sheet.show')) { closeSheet(true); return; }
      return render();
    }
    case 'plRemove': {
      const p = myPls.find(x => x.id === d.id); if (!p) return;
      ask({ title: `移除「${p.name}」？`, msg: '只會從 SHeard 拿掉，不會刪除 Spotify 上的清單。', ok: '移除', cancel: '取消' })
        .then(ok => { if (!ok) return; myPls = myPls.filter(x => x.id !== p.id); saveMyPls(); if (state.view?.type === 'playlist') goBack(); else render(); toast(`已移除「${p.name}」`); });
      if ($('#sheet.show')) hideSheet();
      return;
    }
    case 'sortFlip': { const st = libSt(), c = sortOf(st); db.settings.sort[st] = { key: c.key, desc: !c.desc }; save(); return render(); }
    case 'manual': return openManual();
    case 'export': return exportData();
    case 'import': return $('#importFile').click();
    case 'spLogin': return spotifyLogin();
    case 'spLogout': spotifyLogout(); toast('已中斷 Spotify'); return openMenu();
    case 'syncNow': await syncNow(true); return openMenu();
    case 'logout': await sb.auth.signOut(); sbUser = null; toast('已登出（本機資料保留）'); return openMenu();
    case 'loginReset': state.login = {}; return openMenu();
  }
});
// 每次切回 App：同步資料，並重新抓 Spotify 最近播放
document.addEventListener('visibilitychange', () => { if (!document.hidden) { syncNow(); if (spOn() && Date.now() - (state.sp.loadedAt || 0) > 30000) loadSpotifyHome(true); setTimeout(syncPlArt, 8000); } });
setTimeout(syncPlArt, 8000);
$('#scrim').onclick = () => closeSheet();
// 面板打開時，在背景遮罩上滑動不會捲動底下的頁面
$('#scrim').addEventListener('touchmove', e => e.preventDefault(), { passive: false });
// 下拉重新整理（首頁／演出者／已聽過）：首頁重抓最近播放；演出者重抓每位的完整作品數；三頁都會完整雲端同步
(() => {
  const TH = 70, MAX = 110;
  let y0 = 0, x0 = 0, pull = 0, on = false, mode = null, busy = false;
  const ptr = document.createElement('div');
  ptr.id = 'ptr'; ptr.innerHTML = '<div class="ptr-ic"></div>';
  document.body.appendChild(ptr);
  const app = () => $('#app');
  const ok = () => (!state.view || state.view.type === 'artist' || state.view.type === 'playlist') && (state.tab !== 'search' || state.view || (!state.searchFocus && !state.results && !state.q))
    && !(document.activeElement && document.activeElement.tagName === 'INPUT')
    && !$('#sheet').classList.contains('show') && !document.querySelector('.dialog');
  const paint = (d, anim) => {
    const a = app();
    [a, ptr].forEach(el => el.style.transition = anim ? 'transform .25s ease, opacity .25s' : 'none');
    a.style.transform = d ? `translateY(${d}px)` : '';
    ptr.style.transform = `translateY(${d - 40}px)`;
    ptr.style.opacity = d ? Math.min(1, d / TH) : 0;
    ptr.firstChild.style.transform = `rotate(${d * 4}deg)`;
    ptr.classList.toggle('ready', d >= TH);
  };
  document.addEventListener('touchstart', e => {
    if (busy || e.touches.length !== 1 || !ok() || (window.scrollY || document.documentElement.scrollTop) > 0) return;
    on = true; mode = null; pull = 0; y0 = e.touches[0].clientY; x0 = e.touches[0].clientX;
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!on) return;
    const dy = e.touches[0].clientY - y0, dx = e.touches[0].clientX - x0;
    if (!mode) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      mode = dy > 0 && Math.abs(dy) > Math.abs(dx) && (window.scrollY || 0) <= 0 ? 'pull' : 'no';
      if (mode === 'no') { on = false; return; }
    }
    e.preventDefault();
    pull = Math.min(MAX, dy > 0 ? dy * 0.5 : 0);
    paint(pull);
  }, { passive: false });
  const end = async () => {
    if (!on) return; on = false;
    if (mode !== 'pull') return;
    if (pull < TH) return paint(0, true);
    busy = true; ptr.classList.add('busy'); paint(56, true);
    const t0 = Date.now(), tab = state.tab;
    // 雲端同步：如果剛好在同步，等它結束再完整同步一次
    const sync = async () => { if (!sbUser) return; for (let i = 0; syncing && i < 40; i++) await sleep(250); await syncNow(); };
    let msg = '', n = 0;
    const syncMsg = () => !sbUser ? '' : state.syncErr ? '同步失敗：' + state.syncErr : '已同步';
    try {
      const av = state.view?.type === 'artist' ? state.view : null;
      const pv = state.view?.type === 'playlist' ? state.view : null;
      if (av) {
        msg = await refreshOneArtist(av);
      } else if (pv) {
        msg = await refreshPlaylist(pv);
      } else if (tab === 'search') {
        if (spOn() && spLoading) await spLoading.catch(() => {});   // 先等前一次抓完，再強制重抓一次最新的
        await Promise.allSettled([spOn() ? loadSpotifyHome(true) : null, sync()]);
        msg = state.sp.err ? '最近播放更新失敗：' + state.sp.err : spOn() ? '最近播放已更新' : syncMsg();
      } else if (tab === 'artists') {
        await sync();
        n = refreshAllArtists();   // 每位演出者在背景一位一位重抓，標題下方顯示進度，全部完成會提示
        msg = spBlocked() ? 'Spotify 限制中，先不重抓；打開演出者頁會自動再試' : n ? '' : '演出者都在一小時內更新過了';
      } else {
        await sync();
        msg = syncMsg();
      }
    } catch (e) { msg = '重新整理失敗：' + e.message; }
    refreshLog.unshift({ tab, at: new Date().toLocaleTimeString('zh-TW', { hour12: false }), ms: Date.now() - t0, msg: msg || `演出者 ${n} 位排入重抓` });
    refreshLog.length = Math.min(refreshLog.length, 8);
    if (msg) toast(msg);
    if (Date.now() - t0 < 500) await new Promise(r => setTimeout(r, 500 - (Date.now() - t0)));
    ptr.classList.remove('busy'); busy = false; paint(0, true);
    if (state.tab !== tab) return;
    if (state.view) { if ((state.view.type === 'artist' || state.view.type === 'playlist') && !$('#sheet.show')) render(); return; }
    if (tab === 'search') { if (!state.results) updateSearchBody(); } else render();
  };
  document.addEventListener('touchend', end); document.addEventListener('touchcancel', end);
})();

// 專輯列表的點擊：手指放開就直接打開（iPhone 點在文字上有時不會觸發 click）
(() => {
  let row = null, x0 = 0, y0 = 0, t0 = 0, moved = false;
  document.addEventListener('touchstart', e => {
    row = null;
    if (e.touches.length > 1) return;
    const r = e.target.closest('.arow[data-open], .srow[data-open]');
    if (!r || e.target.closest('button,[data-heard],[data-arch],a,input')) return;
    row = r; moved = false; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (row && (Math.abs(e.touches[0].clientX - x0) > 8 || Math.abs(e.touches[0].clientY - y0) > 8)) moved = true;
  }, { passive: true });
  document.addEventListener('touchend', e => {
    const r = row; row = null;
    if (!r || moved || Date.now() - t0 > 600 || !document.contains(r)) return;
    if ($('#sheet').classList.contains('show')) return;
    e.preventDefault();                       // 不再產生 click，避免打開兩次
    r.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }, { passive: false });
})();
// 面板打開時，後面的頁面不能被捲動：面板內容捲到底（或本來就不用捲）時，擋掉往後面頁面傳的捲動
(() => {
  let sy = 0;
  document.addEventListener('touchstart', e => { sy = e.touches[0]?.clientY || 0; }, { passive: true, capture: true });
  document.addEventListener('touchmove', e => {
    const s = $('#sheet');
    if (!s.classList.contains('show') || e.defaultPrevented) return;
    if (!s.contains(e.target)) { e.preventDefault(); return; }
    const dy = (e.touches[0]?.clientY || 0) - sy;
    const max = s.scrollHeight - s.clientHeight;
    if (max <= 1 || (dy < 0 && s.scrollTop >= max - 1) || (dy > 0 && s.scrollTop <= 0)) e.preventDefault();
  }, { passive: false });
})();
(() => { // 下滑關閉：拖曳時 1:1 跟手，放開時依距離或速度決定收回或彈回
  const s = $('#sheet'), scrim = $('#scrim');
  let y0 = null, dy = 0, dragging = false, lastY = 0, lastT = 0, v = 0;
  const reset = () => { s.style.transition = scrim.style.transition = ''; };
  s.addEventListener('touchstart', e => {
    if (e.touches.length > 1) { y0 = null; return; }
    y0 = (s.scrollTop <= 0 || e.target.closest('.grab')) ? e.touches[0].clientY : null;
    dy = 0; v = 0; dragging = false; lastY = y0; lastT = e.timeStamp;
  }, { passive: true });
  s.addEventListener('touchmove', e => {
    if (y0 === null) return;
    const y = e.touches[0].clientY;
    dy = y - y0;
    if (!dragging) {
      if (dy < 4) { if (dy < -4) y0 = null; return; }   // 往上滑＝捲動內容，不拖曳
      dragging = true;
      s.style.transition = scrim.style.transition = 'none';
    }
    e.preventDefault();
    const dt = e.timeStamp - lastT;
    if (dt > 0) v = 0.8 * ((y - lastY) / dt) + 0.2 * v;  // 平滑後的速度（px/ms）
    lastY = y; lastT = e.timeStamp;
    const d = Math.max(0, dy);
    s.style.transform = `translateY(${d}px)`;
    scrim.style.opacity = String(Math.max(0, 1 - d / (s.offsetHeight || 1)));
  }, { passive: false });
  const end = () => {
    if (y0 === null) return;
    y0 = null;
    if (!dragging) return;
    dragging = false;
    reset();
    const close = dy > Math.min(160, s.offsetHeight * 0.3) || v > 0.45;
    // 同一個畫格內移除 inline 樣式，讓動畫從手指放開的位置接續，不會先彈回再收
    s.style.transform = ''; scrim.style.opacity = '';
    if (close) closeSheet();
  };
  s.addEventListener('touchend', end);
  s.addEventListener('touchcancel', end);
})();

/* ================= 快速標記：網址加 ?np 直接跳出「正在播放」的專輯（給 iPhone 捷徑／背面輕點用） ================= */
async function quickNowPlaying() {
  if (!CFG.SPOTIFY_CLIENT_ID) return;
  if (!spOn()) {
    state.current = null;
    $('#sheet').innerHTML = `<div class="grab"></div><div style="text-align:center;padding:10px 0 4px">
      <h2 style="margin:0 0 6px">先連結 Spotify</h2>
      <div class="muted small">這個瀏覽器還沒連結 Spotify，連結一次之後就能一鍵標記正在播放的專輯</div>
      <div class="two"><button class="big-btn solid" data-act="spLogin">連結 Spotify</button></div></div>`;
    return showSheet();
  }
  $('#sheet').innerHTML = '<div class="grab"></div><div class="spinner"></div>'; showSheet();
  try {
    const v = await spNowPlaying();
    state.sp.np = v;
    if (!v) { hideSheet(); render(); return toast('Spotify 目前沒有在播放'); }
    state.npKey = albumKey(v.album);
    openAlbum(state.npKey);
  } catch (e) { hideSheet(); render(); toast(e.message); }
}

/* ================= 啟動 ================= */
(async () => {
  purgeWant(); migrateKeys(); save();
  try { screen.orientation?.lock?.('portrait').catch(() => {}); } catch (e) {}   // 支援的裝置固定直向（iPhone 的 Safari 不支援，要用控制中心的直向鎖定）
  await spotifyCallback();
  if (spClientChanged && !spTok) toast('已換成新的 Spotify App，請到設定重新連結 Spotify');
  const wantNp = new URLSearchParams(location.search).has('np');
  if (wantNp) history.replaceState(null, '', spRedirect());
  render();
  initSync();
  if (wantNp) quickNowPlaying();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
