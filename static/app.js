(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  const LS = {
    get(k, d) { try { const v = localStorage.getItem('wp_' + k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('wp_' + k, v); } catch (e) {} },
  };
  // 每个标签页各自一个 cid（同一浏览器开多个标签 = 多个观众）
  const SS = {
    get(k, d) { try { const v = sessionStorage.getItem('wp_' + k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { sessionStorage.setItem('wp_' + k, v); } catch (e) {} },
  };

  // ------------------------------------------------------------------ 状态
  const S = {
    ws: null, room: null, me: null, members: [], host: null, control: 'all',
    video: null,
    play: { playing: false, time: 0, rate: 1, ts: 0 },
    offset: 0, connected: false, joined: false, left: false,
    suppress: 0, microUntil: 0, pendingSeek: null, loaded: false,
    unread: 0, typing: {}, lastTypingSent: 0, typTimer: null,
    hls: null, objectUrl: null, retries: 0, retryTimer: null,
    reactThrottle: 0,
    lastEmbyItem: null, embyRetried: false,
    // 本地模式（没有服务器时，同一浏览器的多个标签页用 BroadcastChannel 互联）
    local: false, ch: null, peers: {}, joinedAt: 0, chatLog: [], beaconTimer: null, pruneTimer: null,
  };

  const PREVIEW = /\.minis\.localhost$/.test(location.hostname);

  // ------------------------------------------------------------------ Android 原生播放器桥
  // APK 里（MainActivity + ExoPlayer）提供 window.AndroidNative；有它就用原生播放器播（MKV / HEVC 都能解）
  const NATIVE = !!(window.AndroidNative && typeof window.AndroidNative.play === 'function');
  // 「能播」判定：网页里只有 Playable===true；APK 里 ExoPlayer 还能解 MKV（PlayableState==='mkv'）
  function isOkItem(it) {
    if (!it) return false;
    if (it.Playable === true) return true;
    return NATIVE && it.PlayableState === 'mkv';
  }
  const nativeShim = NATIVE ? (function () {
    const L = {};
    const st = { playing: false, ready: false, time: 0, dur: NaN, rate: 1 };
    let prevPlaying = false, prevReady = false;
    const shim = {
      addEventListener(ev, fn) { (L[ev] = L[ev] || []).push(fn); },
      _fire(ev) { (L[ev] || []).forEach(function (f) { try { f(); } catch (e) {} }); },
      get currentTime() { return st.time; },
      set currentTime(t) { st.time = +t || 0; try { AndroidNative.seekTo(st.time); } catch (e) {} },
      get paused() { return !st.playing; },
      get readyState() { return st.ready ? 4 : 0; },
      get seeking() { return false; },
      get ended() { return false; },
      get duration() { return st.dur; },
      get playbackRate() { return st.rate; },
      set playbackRate(r) { st.rate = +r || 1; try { AndroidNative.setRate(st.rate); } catch (e) {} },
      get error() { return null; },
      play() { try { AndroidNative.resume(); } catch (e) {} return Promise.resolve(); },
      pause() { try { AndroidNative.pause(); } catch (e) {} },
      getAttribute(k) { return k === 'src' ? (window.__npSrc || '') : null; },
      _st: st
    };
    setInterval(function () {
      let s = null;
      try { s = JSON.parse(AndroidNative.getState()); } catch (e) { return; }
      if (!s) return;
      st.time = +s.time || 0;
      st.dur = s.duration > 0 ? +s.duration : NaN;
      st.ready = !!s.ready;
      st.rate = (window.__wp && window.__wp.play && window.__wp.play.rate) || 1;
      if (st.ready !== prevReady) { prevReady = st.ready; if (st.ready) { shim._fire('loadedmetadata'); shim._fire('canplay'); } }
      if (!!s.playing !== prevPlaying) {
        prevPlaying = !!s.playing;
        if (s.playing) { shim._fire('playing'); shim._fire('play'); } else { shim._fire('pause'); }
      }
    }, 300);
    return shim;
  })() : null;

  const EMOJIS = ['😀','😂','🤣','😊','😍','😘','🤩','😎','🤔','😅','😭','😱','🥹','😡','🤯','🥳','😴','🤗','🙄','😏',
    '❤️','💔','🔥','✨','🎉','👍','👎','👏','🙏','💪','🍿','🍺','🎬','😋','🤤','👀','💀','🤡','🐶','🐱',
    '🌹','🍀','⚡','🌈','💯','🎊','🎁','😇','😜','🫠'];

  const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function randRoom(n) {
    let s = '';
    for (let i = 0; i < (n || 4); i++) s += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    return s;
  }
  function randCid() {
    const a = new Uint8Array(8);
    (crypto.getRandomValues ? crypto.getRandomValues(a) : a.forEach((_, i) => a[i] = Math.floor(Math.random() * 256)));
    return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
  }
  const serverNow = () => Date.now() / 1000 + S.offset;
  const clip = (s, n) => { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function toast(text, ms) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(t._tm);
    t._tm = setTimeout(() => t.classList.remove('show'), ms || 2400);
  }

  // ------------------------------------------------------------------ 首页
  const inName = $('#in-name'), inRoom = $('#in-room');
  let cid = SS.get('cid', '');
  if (!cid) { cid = randCid(); SS.set('cid', cid); }

  (function initLanding() {
    const qp = new URLSearchParams(location.search);
    let room = qp.get('room') || '';
    if (!room) {
      const m = location.pathname.match(/^\/room\/([^\/]+)/);
      if (m) room = decodeURIComponent(m[1]);
    }
    inName.value = LS.get('name', '');
    inRoom.value = (room || LS.get('room', '') || randRoom(4)).toUpperCase();
    // 转屏重建后自动重新进房：恢复房间名/密码（sessionStorage）
    try { S.roomTitle = SS.get('roomTitle', '') || ''; S.roomPass = SS.get('roomPass', '') || ''; } catch (e) {}

    const autoEnter = !!room && !!inName.value.trim();
    if (!room) qp.set('room', inRoom.value);
    if (autoEnter) setTimeout(enterRoom, 60);
  })();

  $('#btn-dice').addEventListener('click', () => { inRoom.value = randRoom(4); });
  $('#btn-enter').addEventListener('click', enterRoom);
  [inName, inRoom].forEach(el => el.addEventListener('keydown', e => { if (e.key === 'Enter') enterRoom(); }));

  function enterRoom() {
    let room = (inRoom.value || '').trim().toUpperCase().replace(/[^A-Z0-9_\-]/g, '');
    if (!room) { room = randRoom(4); inRoom.value = room; }
    const name = (inName.value || '').trim() || ('观众' + Math.floor(Math.random() * 900 + 100));
    LS.set('name', name); LS.set('room', room);
    S.room = room; S.left = false; S.joined = false;
    if (!PREVIEW && /^https?:$/.test(location.protocol)) { try { history.replaceState(null, '', '/?room=' + encodeURIComponent(room)); } catch (e) {} }
    $('#landing').classList.add('hidden');
    $('#room').classList.remove('hidden');
    $('#tb-room-text').textContent = room;
    document.title = room + ' · 一起看';
    connect();
  }

  $('#btn-home').addEventListener('click', () => {
    S.left = true;
    pendingVideo = null;
    S.roomTitle = ''; S.roomPass = '';
    if (NATIVE) { try { AndroidNative.stop(); } catch (e) {} }
    stopLocal();
    if (S.ws) { try { S.ws.close(); } catch (e) {} }
    clearTimeout(S.retryTimer);
    $('#room').classList.add('hidden');
    $('#landing').classList.remove('hidden');
    if (!PREVIEW && /^https?:$/.test(location.protocol)) { try { history.replaceState(null, '', '/'); } catch (e) {} }
    inRoom.value = randRoom(4);
    document.title = '一起看 · 在线同步观影';
    $('#chatlist').innerHTML = '';
    resetVideoUI();
  });

  // ------------------------------------------------------------------ WebSocket
  function connect() {
    if (!/^https?:$/.test(location.protocol)) { startLocal(); return; }
    // Minis 内置预览（https://xxx.minis.localhost）没有后端，直接进本地多标签模式
    if (PREVIEW) { startLocal(); return; }
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    let ws;
    try { ws = new WebSocket(url); } catch (e) { scheduleReconnect(); return; }
    S.ws = ws;
    setNet('连接中…', '');

    ws.onopen = () => {
      S.retries = 0;
      send({ t: 'join', room: S.room, name: LS.get('name', '观众'), cid, title: S.roomTitle || '', pass: S.roomPass || '' });
      startPing();
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      handle(m);
    };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      S.connected = false;
      S.joined = false;
      stopPing();
      if (!S.left) {
        if (!S.joined && S.retries >= 2) { startLocal(true); return; }
        setNet('重连中…', 'bad');
        scheduleReconnect();
      }
    };
    ws.onerror = () => {};
  }

  function scheduleReconnect() {
    clearTimeout(S.retryTimer);
    S.retries++;
    const wait = Math.min(5000, 600 + S.retries * 900);
    S.retryTimer = setTimeout(() => { if (!S.left && S.room) connect(); }, wait);
  }

  function send(obj) {
    if (S.local) { localSend(obj); return true; }
    if (S.ws && S.ws.readyState === 1) { try { S.ws.send(JSON.stringify(obj)); return true; } catch (e) {} }
    return false;
  }

  function setNet(text, cls) {
    const el = $('#net');
    el.textContent = text;
    el.className = 'net ' + (cls || '');
  }

  let pingTimer = null;
  function startPing() {
    stopPing();
    pingTimer = setInterval(() => {
      // 同时作为心跳与对时
      send({ t: 'ping', c: Date.now() });
    }, 12000);
    send({ t: 'ping', c: Date.now() });
  }
  function stopPing() { if (pingTimer) { clearInterval(pingTimer); pingTimer = null; } }

  // ------------------------------------------------------------------ 消息处理
  function handle(m) {
    switch (m.t) {
      case 'welcome': onWelcome(m); break;
      case 'members': onMembers(m.members); break;
      case 'chat': onChat(m.msg); break;
      case 'video': onVideoMsg(m); break;
      case 'ctl': onCtl(m); break;
      case 'reaction': spawnEmoji(m.emoji, m.x, m.name); break;
      case 'toast': toast(m.text); break;
      case 'error': {
        toast(m.msg || '出错了', 3200);
        if (m.code === 'badpass') {
          try {
            const p = window.prompt('这个房间设了密码，请输入 6 位数字密码：');
            if (p) {
              S.roomPass = p.trim();
              send({ t: 'join', room: S.room, name: LS.get('name', '观众'), cid, title: S.roomTitle || '', pass: S.roomPass });
            }
          } catch (e) {}
        }
        break;
      }
      case 'typing': onTyping(m); break;
      case 'room': S.control = m.control; renderControl(); break;
      case 'host': S.host = m.host; onMembers(S.members); break;
      case 'pong': {
        const now = Date.now();
        const rtt = (now - (m.c || now)) / 1000;
        if (rtt >= 0 && rtt < 0.8) {
          const est = m.serverNow - (now / 1000 - rtt / 2);
          S.offset = S.offset ? S.offset * 0.7 + est * 0.3 : est;
        }
        break;
      }
    }
  }

  function onWelcome(m) {
    S.connected = true; S.joined = true; S.retries = 0;
    S.offset = m.room.serverNow - Date.now() / 1000;
    S.me = m.you; S.room = m.room.id;
    S.host = m.room.host; S.control = m.room.control;
    if (m.room.title) { S.roomTitle = m.room.title; }
    if (S.roomTitle) { const t = $('#tb-room-text'); if (t) t.textContent = S.roomTitle; document.title = S.roomTitle + ' · 一起看'; }
    setNet('已连接', 'ok');

    // 聊天记录
    $('#chatlist').innerHTML = '';
    if (!m.chat || !m.chat.length) {
      addChatDom({ cid: 'system', kind: 'system', text: '房间已建好，把链接发给朋友一起看 🍿', ts: Date.now() / 1000 });
    } else {
      m.chat.forEach(c => addChatDom(c, true));
      scrollChat(true);
    }

    onMembers(m.room.members);
    renderControl();

    // 恢复播放状态
    const p = m.room.play || {};
    if (p.playing !== undefined) {
      S.play = { playing: !!p.playing, time: +p.time || 0, rate: +p.rate || 1, ts: m.room.serverNow };
    }
    const v = m.room.video;
    if (v && v.url && (!S.video || S.video.url !== v.url)) {
      onVideoMsg({ video: v, by: '', silent: true });
    } else if (S.video) {
      applyPlay(true);
    }
    updateEmptyState();
    // 「一起看·创建房间」弹窗里选了视频的：进房后自动开播
    if (pendingCreateItem) {
      const it = pendingCreateItem; pendingCreateItem = null;
      try { onItemClick(it, null); } catch (e) {}
    } else if (pendingCreateUrl) {
      const u = pendingCreateUrl; pendingCreateUrl = null;
      try { playUrl(u, '自定义视频'); } catch (e) {}
    }
    // 从首页直接选片进来的：进房后自动开播
    if (pendingVideo) {
      const pv = pendingVideo; pendingVideo = null;
      send({ t: 'video', video: pv });
      toast('已进入房间，开始播放 🎬', 2600);
    }
  }

  function onMembers(list) {
    S.members = list || [];
    const meInList = S.members.find(x => x.cid === cid);
    if (meInList) { S.me = { cid: meInList.cid, name: meInList.name, color: meInList.color }; }
    S.host = (S.members.find(x => x.host) || {}).cid || null;
    renderAvatars();
    renderMembers();
    renderControl();
  }

  function onCtl(m) {
    S.play = { playing: !!m.playing, time: +m.time || 0, rate: +m.rate || 1, ts: +m.ts || serverNow() };
    if (m.playing) S.showStart = false;
    if (m.byCid === cid) { syncNow(false); return; }  // 自己的回声，只做轻微校正
    const who = m.by || '有人';
    if (m.action === 'play') flashHud(who + ' 点了播放');
    else if (m.action === 'pause') flashHud(who + ' 暂停了');
    else if (m.action === 'seek') flashHud(who + ' 拖到了 ' + fmtTime(m.time));
    else if (m.action === 'rate') flashHud(who + ' 调成 ' + m.rate + 'x');
    syncNow(true);
  }

  function sendCtl(action) {
    const v = $('#video');
    let time = v.currentTime, rate = S.play.rate;
    if (action === 'play') rate = S.play.rate || 1;
    if (action === 'rate') rate = v.playbackRate;
    S.play = {
      playing: action === 'play' ? true : (action === 'pause' ? false : S.play.playing),
      time, rate, ts: serverNow(),
    };
    send({ t: 'ctl', action, time, rate });
  }

  // ------------------------------------------------------------------ 片源
  function resetVideoUI() {
    const v = $('#video');
    try { v.pause(); } catch (e) {}
    if (S.hls) { try { S.hls.destroy(); } catch (e) {} S.hls = null; }
    if (S.objectUrl) { try { URL.revokeObjectURL(S.objectUrl); } catch (e) {} S.objectUrl = null; }
    v.removeAttribute('src'); v.load();
    v.classList.remove('has-src');
    S.video = null; S.loaded = false; S.pendingSeek = null;
    $('#bigplay').classList.add('hidden');
    $('#loader').classList.add('hidden');
    $('#video-title').classList.remove('show');
    const lp = $('#local-prompt'); if (lp) lp.remove();
    updateEmptyState();
  }

  function updateEmptyState() {
    const has = !!(S.video && (S.video.kind !== 'local' || $('#video').classList.contains('has-src')));
    $('#empty').classList.toggle('hidden', has);
    $('#video').classList.toggle('has-src', has && $('#video').getAttribute('src') || !!S.hls || !!S.objectUrl);
    if (!has) loadQuickPicks();
  }

  function setVideo(video, opts) {
    opts = opts || {};
    const v = $('#video');
    if (S.video && S.video.url === video.url) { applyPlay(true); return; }
    // 清理
    if (S.hls) { try { S.hls.destroy(); } catch (e) {} S.hls = null; }
    if (S.objectUrl) { try { URL.revokeObjectURL(S.objectUrl); } catch (e) {} S.objectUrl = null; }
    const lp = $('#local-prompt'); if (lp) lp.remove();
    S.video = video; S.loaded = false; S.pendingSeek = null;

    $('#empty').classList.add('hidden');
    $('#loader').classList.remove('hidden');
    $('#bigplay').classList.add('hidden');
    hideVideoError();
    S.showStart = false;
    $('#video-title').textContent = '🎬 ' + (video.title || '正在播放');
    $('#video-title').classList.add('show');
    clearTimeout(S._titleTm);
    S._titleTm = setTimeout(() => $('#video-title').classList.remove('show'), 4200);

    if (video.kind === 'local' || /^local:/.test(video.url || '')) {
      // 对方用本地文件：提示我也挑同一部
      showLocalPrompt(video.title || '本地视频');
      $('#loader').classList.add('hidden');
      return;
    }

    const url = video.url;
    if (NATIVE) {
      // 原生 ExoPlayer：mp4 走 raw=1 直通（原画质）；
      // MKV 走服务端转封装（视频 copy + 音频 AAC）——否则 TrueHD/DTS 音轨 ExoPlayer 放不出声
      let nurl = url.charAt(0) === '/' ? (location.origin + url) : url;
      if (video.kind !== 'mkv' && nurl.indexOf('/stream') >= 0) nurl += (nurl.indexOf('?') >= 0 ? '&' : '?') + 'raw=1';
      window.__npSrc = url;
      try { window.AndroidNative.play(nurl, video.title || ''); } catch (e) {}
      v.classList.add('has-src');
      return;
    }
    const wantHls = video.kind === 'hls' || /\.m3u8(\?|$)/i.test(url) || /[?&]c=m3u8(\b|&|$)/i.test(url);
    if (wantHls) {
      loadHls(url);
    } else {
      v.src = url;
    }
    v.classList.add('has-src');
    try { v.load(); } catch (e) {}
  }

  function showLocalPrompt(title) {
    let lp = $('#local-prompt');
    if (!lp) {
      lp = document.createElement('div');
      lp.id = 'local-prompt';
      lp.className = 'empty';
      lp.innerHTML =
        '<div class="empty-ic">📁</div>' +
        '<h3>对方正在看本地文件</h3>' +
        '<p>《' + esc(title) + '》<br>在你设备上也选同一部片子，就能一起同步看。</p>' +
        '<div class="empty-btns"><label class="btn primary" style="cursor:pointer">选择我的本地文件<input type="file" accept="video/*" id="local-file-join" style="display:none"></label></div>' +
        '<p class="hint">文件不会上传，只在本机播放；进度、暂停仍然全员同步。</p>';
      $('#screen').appendChild(lp);
      lp.querySelector('#local-file-join').addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        loadLocalFile(f, false);
        lp.remove();
      });
    }
    lp.classList.remove('hidden');
    updateEmptyState();
    $('#empty').classList.add('hidden');
  }

  function loadLocalFile(file, announce) {
    const v = $('#video');
    if (S.hls) { try { S.hls.destroy(); } catch (e) {} S.hls = null; }
    if (S.objectUrl) { try { URL.revokeObjectURL(S.objectUrl); } catch (e) {} }
    S.objectUrl = URL.createObjectURL(file);
    const lp = $('#local-prompt'); if (lp) lp.remove();
    S.loaded = false;
    v.src = S.objectUrl;
    v.classList.add('has-src');
    $('#empty').classList.add('hidden');
    $('#loader').classList.remove('hidden');
    $('#video-title').textContent = '📁 ' + file.name;
    $('#video-title').classList.add('show');
    try { v.load(); } catch (e) {}
    if (announce) {
      const video = { url: 'local:' + encodeURIComponent(file.name), title: file.name, kind: 'local' };
      S.video = video;
      send({ t: 'video', video });
    }
  }

  function loadHls(url) {
    const v = $('#video');
    if (v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = url;
      return;
    }
    const start = () => {
      if (!window.Hls || !window.Hls.isSupported()) {
        v.src = url;
        $('#loader').classList.add('hidden');
        toast('这个浏览器不支持 HLS(m3u8) 直播，换 Chrome 或 Safari 试试');
        return;
      }
      const hls = new window.Hls({ maxBufferLength: 30, liveDurationInfinity: true, enableWorker: true });
      S.hls = hls;
      hls.loadSource(url);
      hls.attachMedia(v);
      hls.on(window.Hls.Events.ERROR, (e, data) => {
        if (data && data.fatal) {
          $('#loader').classList.add('hidden');
          if (data.type === 'networkError') { setTimeout(() => { try { hls.startLoad(); } catch (_) {} }, 1500); }
          else { toast('HLS 播放失败：' + (data.details || '未知')); }
        }
      });
    };
    if (window.Hls) return start();
    const loadScript = (src, ok, fail) => {
      const sc = document.createElement('script');
      sc.src = src; sc.onload = ok; sc.onerror = fail;
      document.head.appendChild(sc);
    };
    // 先加载自己服务器上的 hls.js（离线 / 国内网络都稳），失败再退 CDN
    loadScript('vendor/hls.min.js', start, () => {
      loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js', start, () => {
        $('#loader').classList.add('hidden');
        toast('HLS 播放库加载失败（m3u8 片源放不了），换一部 mp4 试试', 3600);
      });
    });
  }

  function onVideoMsg(m) {
    const v = m.video;
    if (!v || !v.url) return;
    setVideo(v, { silent: m.silent });
    if (!m.silent && m.by) toast('🎬 ' + m.by + ' 换了片源：' + (v.title || '…'), 2600);
    // 重置播放状态为暂停在 0
    if (!m.silent) S.play = { playing: false, time: 0, rate: 1, ts: serverNow() };
    updateEmptyState();
    // 换片后是暂停状态：给一个醒目的大播放按钮（点一下才广播 play，全员开播）
    if (!S.play.playing) { S.showStart = true; showBigPlay('点击开始播放'); }
  }

  // ------------------------------------------------------------------ 播放同步
  const videoEl = NATIVE ? nativeShim : $('#video');

  videoEl.addEventListener('loadedmetadata', () => {
    S.loaded = true;
    $('#loader').classList.add('hidden');
    syncNow(true);
  });
  videoEl.addEventListener('canplay', () => { $('#loader').classList.add('hidden'); });
  videoEl.addEventListener('waiting', () => { if (S.play.playing) $('#loader').classList.remove('hidden'); });
  videoEl.addEventListener('playing', () => {
    $('#loader').classList.add('hidden');
    hideBigPlay();
    hideVideoError();
    S.showStart = false;
  });
  videoEl.addEventListener('error', () => {
    $('#loader').classList.add('hidden');
    if (!S.video) return;
    const code = videoEl.error ? videoEl.error.code : 0;
    // 片库选出来的片子失败且还没重试过 → 自动「重新解析」一次（上游签名链接经常秒级过期）
    if (S.lastEmbyItem && !S.embyRetried) {
      S.embyRetried = true;
      hideVideoError();
      toast('片源拉取失败，自动重新解析一次…（上游网盘链接时效很短）', 3000);
      setTimeout(retryEmby, 1200);
      return;
    }
    const map = {
      1: '播放被中断',
      2: '网络错误：片源地址拉不到（签名过期或上游在限流）→ 点「重新解析」再试',
      3: '解码失败：编码浏览器不支持（常见 MKV/HEVC）→ 换一部 mp4 的',
      4: '地址失效或格式不支持（上游网盘 403/签名过期）→ 点「重新解析」换新链接，或换个片源'
    };
    hideBigPlay();
    showVideoError((map[code] || '未知错误') + (S.video && S.video.title ? '：《' + S.video.title + '》' : ''));
  });

  videoEl.addEventListener('play', () => { if (Date.now() < S.suppress) return; sendCtl('play'); });
  videoEl.addEventListener('pause', () => {
    if (Date.now() < S.suppress || videoEl.ended) return;
    sendCtl('pause');
  });
  videoEl.addEventListener('seeked', () => {
    if (Date.now() < S.suppress || !S.video) return;
    S.play.time = videoEl.currentTime; S.play.ts = serverNow();
    send({ t: 'ctl', action: 'seek', time: videoEl.currentTime, rate: S.play.rate });
  });
  videoEl.addEventListener('ratechange', () => {
    if (Date.now() < S.suppress || Date.now() < S.microUntil) return;
    const r = Math.round(videoEl.playbackRate * 100) / 100;
    if (Math.abs(r - S.play.rate) < 0.01) return;
    sendCtl('rate');
  });

  function expectedTime() {
    const p = S.play;
    return p.playing ? p.time + (serverNow() - p.ts) * p.rate : p.time;
  }

  function showBigPlay(text) {
    const t = $('#bigplay-text');
    if (t && text) t.textContent = text;
    $('#bigplay').classList.remove('hidden');
  }
  function hideBigPlay() { $('#bigplay').classList.add('hidden'); }
  function showVideoError(msg) {
    const box = $('#verror');
    if (!box) return;
    $('#verror-msg').textContent = msg || '';
    box.classList.remove('hidden');
  }
  function hideVideoError() { const box = $('#verror'); if (box) box.classList.add('hidden'); }

  function syncNow(force) {
    if (!S.video) return;
    const v = videoEl;
    if (!v.getAttribute('src') && !S.hls) return;
    const exp = expectedTime();
    S.suppress = Date.now() + 900;
    if (v.readyState < 1) { S.pendingSeek = exp; return; }
    if (force || Math.abs(v.currentTime - exp) > 1.2) {
      try { v.currentTime = Math.max(0, exp); } catch (e) {}
    }
    if (S.play.playing) {
      try { v.playbackRate = clamp(S.play.rate || 1, 0.25, 4); } catch (e) {}
      const pr = v.play();
      if (pr && pr.catch) {
        pr.catch(() => {
          // 自动播放被浏览器拦截 → 显示“点击开始播放”
          if (S.play.playing) showBigPlay('点击继续播放');
        });
      }
    } else {
      try { v.pause(); } catch (e) {}
      if (!S.showStart) hideBigPlay();
    }
    let _d = null;
    try { if (v.readyState >= 2) _d = v.currentTime - exp; } catch (e) {}
    updateHud(_d);
  }

  $('#bigplay').addEventListener('click', () => {
    hideBigPlay();
    hideVideoError();
    const wasPlaying = S.play.playing;
    const exp = expectedTime();
    if (Math.abs(videoEl.currentTime - exp) > 1.2) { try { videoEl.currentTime = exp; } catch (e) {} }
    // 服务器状态本来就是播放：这只是解除浏览器的自动播放拦截，不广播
    // 服务器状态是暂停：用户主动开播 → 不抑制 play 事件，让它广播 ctl play 给所有人
    S.suppress = wasPlaying ? Date.now() + 900 : 0;
    S.showStart = false;
    const pr = videoEl.play();
    if (pr && pr.catch) pr.catch(() => showBigPlay('点击开始播放'));
  });

  function retryEmby() {
    if (!S.lastEmbyItem) { toast('没有可重解析的片库条目，请重新选片'); return; }
    hideVideoError();
    toast('正在重新解析「' + (S.video ? S.video.title : S.lastEmbyItem.Name) + '」（重新取一条新签名链接）…');
    embyPlay(S.lastEmbyItem, '', null);
  }
  const verrBtn = $('#verror-btn');
  if (verrBtn) verrBtn.addEventListener('click', () => { hideVideoError(); openSource(); });
  const retryBtn = $('#verror-retry');
  if (retryBtn) retryBtn.addEventListener('click', retryEmby);

  // 漂移纠正循环
  setInterval(() => {
    if (!S.joined || !S.video) { updateHud(null); return; }
    const v = videoEl;
    if (!v.getAttribute('src') && !S.hls) { updateHud(null); return; }
    if (!S.play.playing || v.paused || v.seeking || v.readyState < 2) { updateHud(null); return; }
    const exp = expectedTime();
    const diff = v.currentTime - exp;
    S.microUntil = Date.now() + 2500;
    if (Math.abs(diff) > 1.6) {
      try { v.currentTime = exp; } catch (e) {}
      flashHud('已对齐进度');
    } else if (Math.abs(diff) > 0.30) {
      const target = clamp((S.play.rate || 1) * (1 - clamp(diff * 0.25, -0.10, 0.10)), 0.4, 2.5);
      try { v.playbackRate = target; } catch (e) {}
    } else if (Math.abs(v.playbackRate - (S.play.rate || 1)) > 0.01) {
      try { v.playbackRate = S.play.rate || 1; } catch (e) {}
    }
    updateHud(diff);
  }, 1000);

  let hudFlashUntil = 0;
  function updateHud(diff) {
    const hud = $('#hud');
    const note = $('#sync-note');
    if (Date.now() < hudFlashUntil) return;
    if (!S.video) {
      hud.classList.add('hidden');
      note.textContent = S.members.length ? (S.members.length + ' 人在房间 · 等待选片') : '等待加入…';
      return;
    }
    hud.classList.remove('hidden', 'good', 'warn');
    if (!S.play.playing) {
      hud.textContent = '⏸ 已暂停';
      note.textContent = '已暂停 · ' + S.members.length + ' 人在房间';
    } else if (diff === null) {
      hud.textContent = '⏳ 缓冲中…';
      note.textContent = '播放中 · ' + S.members.length + ' 人在房间';
    } else {
      hud.classList.add(Math.abs(diff) < 0.3 ? 'good' : 'warn');
      hud.textContent = '● 同步中 · 偏差 ' + Math.abs(diff).toFixed(2) + 's';
      note.textContent = '同步中 · ' + S.members.length + ' 人在房间';
    }
  }

  function flashHud(text) {
    const hud = $('#hud');
    hud.classList.remove('hidden', 'good', 'warn');
    hud.textContent = text;
    hudFlashUntil = Date.now() + 1800;
    setTimeout(() => { hudFlashUntil = 0; }, 1850);
  }

  // 用户主动点原生控件时，抑制窗口内事件不发送 —— 极端情况下（拖动条在抑制期）用 pointerdown 解锁
  videoEl.addEventListener('pointerdown', () => { if (Date.now() < S.suppress) S.suppress = Date.now() + 250; }, true);
  videoEl.addEventListener('keydown', () => { S.suppress = 0; }, true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.joined && S.video) syncNow(true);
  });

  // ------------------------------------------------------------------ 顶部 / 成员
  function renderAvatars() {
    const box = $('#avatars');
    box.innerHTML = '';
    S.members.slice(0, 6).forEach(m => {
      const d = document.createElement('div');
      d.className = 'ava' + (m.cid === cid ? ' me' : '');
      d.style.background = m.color;
      d.textContent = (m.name || '?').slice(0, 1).toUpperCase();
      d.title = m.name;
      if (m.host) d.innerHTML += '<span class="crown">👑</span>';
      box.appendChild(d);
    });
    if (S.members.length > 6) {
      const more = document.createElement('div');
      more.className = 'ava';
      more.style.background = '#2b3348'; more.style.color = '#cfd6e6';
      more.textContent = '+' + (S.members.length - 6);
      box.appendChild(more);
    }
  }

  function renderMembers() {
    $('#tab-member-count').textContent = S.members.length;
    const box = $('#memberlist');
    box.innerHTML = '';
    S.members.forEach(m => {
      const d = document.createElement('div');
      d.className = 'member';
      d.innerHTML =
        '<div class="m-ava" style="background:' + m.color + '">' + esc((m.name || '?').slice(0, 1).toUpperCase()) + '</div>' +
        '<div class="mi"><b>' + esc(m.name) +
        (m.host ? ' <span class="tag">房主</span>' : '') +
        (m.cid === cid ? ' <span class="tag me">我</span>' : '') +
        '</b><i>' + (m.cid === cid ? '这是你' : '已加入') + '</i></div>';
      box.appendChild(d);
    });
    const host = S.members.find(x => x.host);
    $('#members-hint').textContent = '房主：' + (host ? host.name : '—') + ' · 共 ' + S.members.length + ' 人';
  }

  function renderControl() {
    const isHost = S.host === cid;
    const btn = $('#btn-control');
    btn.classList.toggle('hidden', !isHost);
    const hostOnly = S.control === 'host';
    btn.textContent = hostOnly ? '👑 仅房主可控' : '👥 人人可控';
    btn.classList.toggle('on', hostOnly);
    const chk = $('#chk-hostonly');
    chk.checked = hostOnly;
    chk.disabled = !isHost;
  }

  $('#btn-control').addEventListener('click', () => {
    send({ t: 'room', control: S.control === 'host' ? 'all' : 'host' });
  });
  $('#chk-hostonly').addEventListener('change', (e) => {
    send({ t: 'room', control: e.target.checked ? 'host' : 'all' });
  });

  // ------------------------------------------------------------------ 片源弹窗
  function openSource() {
    $('#source-modal').classList.remove('hidden');
    switchSrcTab('emby');
    embyEnsure();
  }
  function closeSource() { $('#source-modal').classList.add('hidden'); }
  $('#btn-source').addEventListener('click', openSource);
  $$('[data-open-source]').forEach(b => b.addEventListener('click', openSource));
  $('#btn-close-source').addEventListener('click', closeSource);
  $('#source-modal').addEventListener('click', (e) => { if (e.target.id === 'source-modal') closeSource(); });

  function normalizeUrl(url) {
    url = (url || '').trim();
    if (!url) return '';
    if (/^([a-z][a-z0-9+.-]*:)?\/\//i.test(url)) return url;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;      // local: / blob: / data:
    const first = url.split('/')[0];
    if (url.includes('/') && first.includes('.') && !url.startsWith('.')) return 'https://' + url;  // 裸域名
    return url;                                             // 相对路径
  }

  function playUrl(url, title) {
    url = normalizeUrl(url);
    if (!url) { toast('请先填一个视频直链'); return; }
    send({ t: 'video', video: { url, title: (title || '').trim() || decodeURIComponent(url.split('/').pop().split('?')[0] || '视频'), kind: 'auto' } });
    closeSource();
  }
  $('#btn-play-url').addEventListener('click', () => playUrl($('#src-url').value, $('#src-title').value));
  $('#src-url').addEventListener('keydown', e => { if (e.key === 'Enter') playUrl($('#src-url').value, $('#src-title').value); });
  $$('.preset').forEach(p => p.addEventListener('click', () => playUrl(p.dataset.url, p.dataset.title)));
  $('#btn-preset-demo').addEventListener('click', () => playUrl('media/demo1.mp4', '内置演示片 · 色彩测试（90 秒）'));
  $('#src-file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    loadLocalFile(f, true);
    closeSource();
    toast('已载入本地文件，进度会同步给所有人');
  });

  // ------------------------------------------------------------------ 聊天
  const chatList = $('#chatlist'), chatInput = $('#chat-input');
  let nearBottom = true;
  chatList.addEventListener('scroll', () => {
    nearBottom = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight < 60;
  });
  function scrollChat(force) {
    if (force || nearBottom) requestAnimationFrame(() => { chatList.scrollTop = chatList.scrollHeight; });
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }
  function fmtClock(ts) {
    const d = new Date((ts || Date.now() / 1000) * 1000);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function addChatDom(msg, silent) {
    const empty = chatList.querySelector('.chat-empty');
    if (empty) empty.remove();
    const mine = msg.cid === cid;
    const div = document.createElement('div');
    if (msg.kind === 'system' || msg.cid === 'system') {
      div.className = 'msg sys';
      div.innerHTML = '<div class="m-text">' + esc(msg.text) + '</div>';
    } else {
      div.className = 'msg' + (mine ? ' me' : '');
      const color = msg.color || '#7c5cff';
      div.innerHTML =
        '<div class="m-ava" style="background:' + (mine ? '#3a4258' : color) + '">' + esc((msg.name || '?').slice(0, 1).toUpperCase()) + '</div>' +
        '<div class="m-body">' +
          '<div class="m-head"><span class="m-name">' + esc(mine ? '我' : msg.name) + '</span><span class="m-time">' + fmtClock(msg.ts) + '</span></div>' +
          '<div class="m-text">' + linkify(msg.text) + '</div>' +
        '</div>';
    }
    chatList.appendChild(div);
    // 限制 DOM 数量
    while (chatList.children.length > 150) chatList.removeChild(chatList.firstChild);
    scrollChat(false);
  }

  function linkify(text) {
    const safe = esc(text);
    return safe.replace(/(https?:\/\/[^\s<]+)/g, u => '<a href="' + u + '" target="_blank" rel="noopener" style="color:#8ab4ff">' + u + '</a>');
  }

  function onChat(msg) {
    S.chatLog.push(msg);
    if (S.chatLog.length > 80) S.chatLog = S.chatLog.slice(-80);
    addChatDom(msg);
    if (msg.cid === 'system') {
      const t = msg.text || '';
      if (/加入了房间/.test(t)) toast(t);
      return;
    }
    if (msg.cid !== cid && !isSideOpen()) {
      S.unread++;
      const b = $('#fab-badge');
      b.textContent = S.unread > 99 ? '99+' : S.unread;
      b.classList.remove('hidden');
    }
    // 对方说话 → 清掉对方输入提示
    if (S.typing[msg.cid]) { delete S.typing[msg.cid]; renderTyping(); }
  }

  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text) return;
    if (!send({ t: 'chat', text })) { toast('还没连上服务器，消息没发出去'); return; }
    chatInput.value = '';
    sendTyping(false);
    chatInput.focus();
  });

  chatInput.addEventListener('input', () => {
    nearBottom = true;
    sendTyping(true);
  });
  chatInput.addEventListener('blur', () => sendTyping(false));

  function sendTyping(on) {
    clearTimeout(S.typTimer);
    if (on) {
      const now = Date.now();
      if (now - S.lastTypingSent > 1500) { send({ t: 'typing', on: true }); S.lastTypingSent = now; }
      S.typTimer = setTimeout(() => { send({ t: 'typing', on: false }); S.lastTypingSent = 0; }, 2200);
    } else if (S.lastTypingSent) {
      send({ t: 'typing', on: false });
      S.lastTypingSent = 0;
    }
  }

  function onTyping(m) {
    if (m.on) S.typing[m.cid] = { name: m.name, ts: Date.now() };
    else delete S.typing[m.cid];
    renderTyping();
  }
  function renderTyping() {
    const now = Date.now();
    const names = Object.values(S.typing).filter(t => now - t.ts < 4000).map(t => t.name);
    for (const k of Object.keys(S.typing)) if (now - S.typing[k].ts >= 4000) delete S.typing[k];
    $('#typing').textContent = names.length ? (names.slice(0, 2).join('、') + (names.length > 2 ? ' 等 ' + names.length + ' 人' : '') + ' 正在输入…') : '';
  }
  setInterval(renderTyping, 1000);

  // 聊天表情面板
  $('#btn-emoji').addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('#emoji-pop');
    if (!pop.children.length) {
      EMOJIS.forEach(em => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = em;
        b.addEventListener('click', () => {
          chatInput.value += em; chatInput.focus();
          pop.classList.add('hidden');
        });
        pop.appendChild(b);
      });
    }
    pop.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#emoji-pop') && !e.target.closest('#btn-emoji')) $('#emoji-pop').classList.add('hidden');
  });

  // ------------------------------------------------------------------ 弹幕
  $$('.react').forEach(b => b.addEventListener('click', () => {
    const now = Date.now();
    if (now - S.reactThrottle < 250) return;
    S.reactThrottle = now;
    send({ t: 'reaction', emoji: b.dataset.emoji, x: 12 + Math.random() * 76 });
  }));

  function spawnEmoji(emoji, x, name) {
    const layer = $('#reactions');
    if (layer.children.length > 40) layer.removeChild(layer.firstChild);
    const d = document.createElement('div');
    d.className = 'float-emoji';
    d.style.left = clamp(x || 50, 4, 92) + '%';
    d.style.setProperty('--rot', (Math.random() * 40 - 20) + 'deg');
    d.style.animationDuration = (2.3 + Math.random() * 0.9) + 's';
    d.innerHTML = esc(emoji) + (name ? '<span class="who">' + esc(name) + '</span>' : '');
    layer.appendChild(d);
    setTimeout(() => d.remove(), 3400);
  }

  // ------------------------------------------------------------------ 侧栏 / 移动端
  const side = $('#side');
  function isSideOpen() {
    if (window.innerWidth > 900) return true;
    return side.classList.contains('open');
  }
  function openSide(tab) {
    side.classList.add('open');
    S.unread = 0;
    $('#fab-badge').classList.add('hidden');
    if (tab) switchTab(tab);
    scrollChat(true);
    if (!tab || tab === 'chat') setTimeout(() => chatInput.focus(), 320);
  }
  function closeSide() { side.classList.remove('open'); }
  $('#fab-chat').addEventListener('click', () => { if (side.classList.contains('open')) closeSide(); else openSide('chat'); });
  $('#btn-close-side').addEventListener('click', closeSide);
  $('#side-handle').addEventListener('click', closeSide);

  function switchTab(name) {
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    $('#pane-chat').classList.toggle('hidden', name !== 'chat');
    $('#pane-members').classList.toggle('hidden', name !== 'members');
    if (name === 'chat') scrollChat(true);
  }
  $$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // ------------------------------------------------------------------ 邀请链接
  function copyInvite() {
    const link = location.origin + '/?room=' + encodeURIComponent(S.room || '');
    const done = () => toast('邀请链接已复制：' + link, 2600);
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(link).then(done).catch(() => fallbackCopy(link, done));
    } else fallbackCopy(link, done);
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动复制链接'); }
    ta.remove();
  }
  $('#btn-copy').addEventListener('click', copyInvite);
  $('#tb-room').addEventListener('click', copyInvite);

  // ------------------------------------------------------------------ 键盘快捷键
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.ctrlKey || e.metaKey || e.altKey) return;
    if ($('#room').classList.contains('hidden')) return;
    const v = videoEl;
    if (e.code === 'Space') { e.preventDefault(); if (v.paused) { S.suppress = 0; v.play().catch(() => {}); } else v.pause(); }
    else if (e.code === 'ArrowRight') { S.suppress = 0; v.currentTime = Math.min((v.duration || 1e9), v.currentTime + 5); }
    else if (e.code === 'ArrowLeft') { S.suppress = 0; v.currentTime = Math.max(0, v.currentTime - 5); }
    else if (e.key === 'f' || e.key === 'F') {
      const sc = $('#screen');
      if (document.fullscreenElement) document.exitFullscreen();
      else if (sc.requestFullscreen) sc.requestFullscreen();
    }
    else if (e.key === 'Escape') { closeSource(); closeSearch(); }
  });

  // 页面关闭时离开
  window.addEventListener('beforeunload', () => { if (S.ws) { try { S.ws.close(); } catch (e) {} } });

  // ------------------------------------------------------------------ 片库（MediaHub / Emby）
  // 说明：MediaHub 是我们自己那台 Emby 兼容宿主。浏览器直连有跨域问题，
  // 所以优先走本机服务端的 /api/emby 代理；代理不存在时（Minis 静态预览 / 静态托管）退化为直连（MediaHub 带 CORS *）。
  const E = {
    base: '', libs: [], libId: '', items: [], total: 0, limit: 30, mode: 'lib', q: '',
    cache: new Map(), loading: false, seriesItem: null, authed: false,
  };
  const EMBY_FALLBACK_BASE = 'https://mediahub-sg-9jyy.onrender.com';
  let embyInited = false;

  function normalizeBase(b) {
    b = (b || '').trim().replace(/\/+$/, '');
    if (!b) return '';
    if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
    return b;
  }
  function embyBase() {
    return normalizeBase($('#emby-base').value) || normalizeBase(LS.get('emby_base', '')) || EMBY_FALLBACK_BASE;
  }

  async function embyGet(path, opts) {
    opts = opts || {};
    const base = embyBase();
    const ck = base + '|' + path;
    if (!opts.noCache) {
      const hit = E.cache.get(ck);
      if (hit && Date.now() - hit.t < (opts.ttl || 60000)) return hit.d;
    }
    // 列表里还有「可播性未知」（Playable undefined）的条目 → 不缓存，下次重新取（
    // 因为 MediaHub 后台预检跑完后再请求就能拿到确定的 Playable，缓存了会一直显示旧状态）
    const hasUnknownPlayable = (d) => !!(d && Array.isArray(d.Items) && /\/Items(\?|$)/.test(path) &&
      d.Items.some(it => it && it.Id && it.Playable === undefined));
    const put = (d) => {
      if (!hasUnknownPlayable(d)) {
        E.cache.set(ck, { t: Date.now(), d: d });
        if (E.cache.size > 100) E.cache.delete(E.cache.keys().next().value);
      }
      return d;
    };
    // 1) 走自己服务端的代理
    let proxied = null;
    try {
      const r = await fetch('/api/emby?base=' + encodeURIComponent(base) + '&path=' + encodeURIComponent(path));
      const ct = r.headers.get('content-type') || '';
      if (ct.indexOf('json') >= 0) {
        const j = await r.json();
        if (r.ok) proxied = j;
        else {
          const msg = (j && j.error) ? String(j.error) : ('HTTP ' + r.status);
          throw new Error(msg);
        }
      }
    } catch (e) {
      const m = String(e && e.message || e);
      if (/^(upstream|bad path|HTTP \d)/.test(m)) throw new Error(m === 'bad path' ? '路径不被允许' : m);
      // 网络错误 / 404 静态页 → 尝试直连
    }
    if (proxied) return put(proxied);
    // 2) 直连 MediaHub
    let r2;
    try { r2 = await fetch(base + path); }
    catch (e) { throw new Error('连不上 MediaHub（' + (e && e.message || e) + '）'); }
    if (!r2.ok) throw new Error('MediaHub 返回 HTTP ' + r2.status);
    return put(await r2.json());
  }

  function embySetStatus(html, isErr) {
    const el = $('#emby-status');
    el.innerHTML = html;
    el.classList.toggle('err', !!isErr);
  }

  async function embyEnsure() {
    if (embyInited) return;
    embyInited = true;
    let base = normalizeBase(LS.get('emby_base', ''));
    if (!base) {
      try {
        const r = await fetch('/api/emby-config');
        if (r.ok) { const j = await r.json(); if (j && j.base) base = normalizeBase(j.base); }
      } catch (e) {}
    }
    $('#emby-base').value = base || EMBY_FALLBACK_BASE;
    embyConnect();
  }

  async function embyConnect() {
    const base = normalizeBase($('#emby-base').value) || EMBY_FALLBACK_BASE;
    $('#emby-base').value = base;
    LS.set('emby_base', base);
    E.cache.clear(); E.libs = []; E.libId = ''; E.items = []; E.mode = 'lib';
    embySetStatus('正在读取片库…');
    $('#emby-libs').classList.add('hidden');
    $('#emby-grid').innerHTML = '';
    $('#emby-more-wrap').classList.add('hidden');
    try {
      const d = await embyGet('/emby/UserViews');
      const libs = (d.Items || []).filter(x => x.CollectionType !== 'playlists' && x.CollectionType !== 'boxsets');
      if (!libs.length) { embySetStatus('这台服务器没有可用的片库', true); return; }
      // 排序：4K专区 → 其它 py 源 → 其它（免扫4K 等）→ MediaHub 基础库 lib:* 放最后（123pan 不稳，别优先显示）
      const lrank = (l) => { const id = l.Id || '';
        if (/^pyv:k4zone:/.test(id)) return 0;
        if (/^pyv:/.test(id)) return 1;
        if (/^lib:/.test(id)) return 3;
        return 2; };
      libs.sort((a, b) => lrank(a) - lrank(b));
      E.libs = libs;
      $('#emby-libs').classList.remove('hidden');
      renderLibs();
      embySetStatus('共 <b>' + libs.length + '</b> 个片库 · 点上面的胶囊切换（要搜片名请点右上角 🔍 搜索）');
      const want = LS.get('emby_lib', '');
      const wantLib = libs.find(l => l.Id === want && !/^lib:/.test(l.Id || ''));
      const pick = wantLib || libs[0];
      loadLib(pick.Id);
    } catch (e) {
      embySetStatus('连接失败：' + esc(e.message || e) + '<br>检查地址能不能打开，或稍后再试', true);
    }
  }

  function renderLibs() {
    const box = $('#emby-libs');
    box.innerHTML = '';
    E.libs.forEach(l => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lib' + (l.Id === E.libId ? ' active' : '');
      b.textContent = l.Name;
      b.addEventListener('click', () => loadLib(l.Id));
      box.appendChild(b);
    });
    const act = box.querySelector('.lib.active');
    if (act && act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {} }
  }

  function posterUrl(id) {
    return embyBase() + '/emby/Items/' + encodeURIComponent(id) + '/Images/Primary?maxWidth=300&quality=80&api_key=x';
  }

  function makeCard(it) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ci';
    b.dataset.id = it.Id;
    const badge = it.Type === 'Series' ? '剧集' : (it.Type === 'Episode' ? '单集' : '');
    if (!isOkItem(it) && it.Playable === false) { b.classList.add('off'); }
    b.innerHTML =
      '<span class="ci-poster"><span class="ci-ph">🎞️</span>' +
      (badge ? '<span class="ci-badge">' + badge + '</span>' : '') +
      ((it.Playable === false && !isOkItem(it)) ? '<span class="ci-off-tag">✕ 播不了</span>' : '') + '</span>' +
      '<span class="ci-name">' + esc(clip(it.Name || '未命名', 26)) + '</span>';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = posterUrl(it.Id);
    img.onerror = () => { try { img.remove(); } catch (e) {} };
    b.querySelector('.ci-poster').prepend(img);
    b.addEventListener('click', () => onItemClick(it, b));
    return b;
  }

  function renderItems(items, append) {
    const grid = $('#emby-grid');
    grid.style.display = '';
    if (!append) grid.innerHTML = '';
    // 全显示：可播的排前面（服务端已排序），播不了的灰显（makeCard 会加 .off + 播不了角标）
    let show = (items || []).filter(Boolean);
    if (NATIVE) show = show.slice().sort((a, b) => (isOkItem(b) ? 1 : 0) - (isOkItem(a) ? 1 : 0));
    if (!show.length && !append) {
      grid.innerHTML = '<div class="chat-empty" style="grid-column:1/-1">这里没有内容</div>';
      return;
    }
    show.forEach(it => grid.appendChild(makeCard(it)));
  }

  // ---- 空房间快捷入口：一进房就显示「片库热门」海报，点一下直接开播 ----
  let quickLoaded = false, quickLoading = false, quickIdx = 0;
  async function loadQuickPicks(force) {
    if (quickLoading) return;
    if (!force && quickLoaded) return;
    quickLoading = true;
    try {
      const views = await embyGet('/emby/UserViews', { ttl: 300000 });
      const all = (views.Items || []).filter(x => x.CollectionType !== 'playlists' && x.CollectionType !== 'boxsets');
      // 4K专区 → 其它 py 源 → 其它（免扫4K 等）→ MediaHub 基础库 lib:* 放最后（123pan 不稳）
      const qk4 = all.filter(l => /^pyv:k4zone:/.test(l.Id || ''));
      const qpy = all.filter(l => /^pyv:/.test(l.Id || '') && !/^pyv:k4zone:/.test(l.Id || ''));
      const qrest = all.filter(l => !/^pyv:/.test(l.Id || '') && !/^lib:/.test(l.Id || ''));
      const qbase = all.filter(l => /^lib:/.test(l.Id || ''));
      const cands = qk4.concat(qpy, qrest, qbase);
      if (!cands.length) return;
      const tries = Math.min(cands.length, 12);
      for (let k = 0; k < tries; k++) {
        const lib = cands[quickIdx % cands.length]; quickIdx++;
        let d;
        try {
          d = await embyGet('/emby/Users/u1/Items?ParentId=' + encodeURIComponent(lib.Id) + '&Recursive=true&StartIndex=0&Limit=14&Fields=Overview', { ttl: 60000 });
        } catch (e) { continue; }
        const items = (d.Items || []).slice(0, 10);   // 全显示，可播的排前，播不了灰显
        if (!items.length) continue;
        const row = $('#quick-row');
        row.innerHTML = '';
        items.forEach(it => row.appendChild(makeCard(it)));
        const lab = $('#quick-label');
        if (lab) lab.textContent = (lib.Name || '片库') + ' · 点海报直接开播';
        $('#quick-picks').classList.remove('hidden');
        quickLoaded = true;
        return;
      }
    } catch (e) {
      // 片库暂时不可达：静默隐藏，用户仍可点「打开完整片库 / 内置演示片」
    } finally {
      quickLoading = false;
    }
  }
  const quickNextBtn = $('#btn-quick-next');
  if (quickNextBtn) quickNextBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); loadQuickPicks(true); });

  async function loadLib(id) {
    E.libId = id; E.mode = 'lib'; E.q = ''; E.seriesItem = null;
    LS.set('emby_lib', id);
    renderLibs();
    const lib = E.libs.find(l => l.Id === id) || {};
    embySetStatus('《' + esc(lib.Name || id) + '》读取中…');
    try {
      const d = await embyGet('/emby/Users/u1/Items?ParentId=' + encodeURIComponent(id) + '&Recursive=true&StartIndex=0&Limit=' + E.limit + '&Fields=Overview');
      E.items = d.Items || [];
      E.total = d.TotalRecordCount != null ? d.TotalRecordCount : E.items.length;
      renderItems(E.items, false);
      const okN = (E.items || []).filter(it => isOkItem(it)).length;
      embySetStatus('《' + esc(lib.Name || id) + '》共 <b>' + E.total + '</b> 部'
        + (okN ? (' · 本页可播 <b style="color:#7ee0a0">' + okN + '</b> 部（排最前）') : '')
        + ' · 灰色 = 播不了 · 点海报选片');
      $('#emby-more-wrap').classList.toggle('hidden', E.items.length >= E.total);
    } catch (e) {
      embySetStatus('读取片库失败：' + esc(e.message || e), true);
    }
  }

  async function embyMore() {
    if (E.loading) return;
    E.loading = true;
    const start = E.items.length;
    try {
      const path = '/emby/Users/u1/Items?ParentId=' + encodeURIComponent(E.libId) + '&Recursive=true&StartIndex=' + start + '&Limit=' + E.limit;
      const d = await embyGet(path);
      const more = d.Items || [];
      E.items = E.items.concat(more);
      renderItems(more, true);
      const total = d.TotalRecordCount != null ? d.TotalRecordCount : E.total;
      $('#emby-more-wrap').classList.toggle('hidden', E.items.length >= total || !more.length);
    } catch (e) {
      toast('加载更多失败：' + (e.message || e));
    } finally {
      E.loading = false;
    }
  }

  // ------------------------------------------------------------------ 搜索（独立弹窗，不再和选片源混在一起）
  const SE = { q: '', items: [], total: 0, limit: 30, loading: false };
  let pendingVideo = null;   // 首页直接选片时：先记下，进房后马上开播

  function openSearch() {
    $('#search-modal').classList.remove('hidden');
    try { embyEnsure(); } catch (e) {}
    setTimeout(() => { const inp = $('#search-input'); if (inp && !inp.value) inp.focus(); }, 60);
  }
  function closeSearch() { $('#search-modal').classList.add('hidden'); }

  // 每条结果归到哪个「源」（左侧栏）
  function pySrcLabel(it) {
    if (!it) return '其它';
    if (it.__py) { const m = { junso: '盘搜免登', pomo: '4K原盘' }; return (m[it.__src] || it.__src) + ' · py'; }
    const id = String(it.Id || '');
    if (id.indexOf('pyi:') === 0) {
      const nm = id.split(':')[1] || '';
      const m = { k4zone: '4K专区', zhencai4k: '臻彩4K', junso: '盘搜免登', pomo: '4K原盘' };
      return (m[nm] || nm) + ' · py';
    }
    if (/^[0-9a-f]{24,}$/i.test(id)) return '免扫4K';
    if (/^\d+$/.test(id)) return 'MediaHub资源库';
    return '其它';
  }
  let SR = { src: '' };   // 当前选中的源（'' = 全部显示）

  function srRow(it) {
    const b = document.createElement('button'); b.type = 'button';
    b.className = 'sr-row' + ((it.Playable === false && !isOkItem(it)) ? ' off' : '');
    const sub = [];
    if (it.ProductionYear) sub.push(String(it.ProductionYear));
    if (it.Type === 'Series') sub.push('剧集'); else if (it.Type === 'Episode') sub.push('单集');
    if (it.Playable === false && !isOkItem(it)) sub.push('✕ 播不了');
    b.innerHTML = '<span class="sr-poster"><span class="ci-ph">🎞️</span></span>' +
      '<span class="sr-meta"><b>' + esc(clip(it.Name || '未命名', 40)) + '</b>' +
      '<i>' + esc(sub.join(' · ') || ' ') + '</i>' +
      '<em>' + esc(pySrcLabel(it)) + '</em></span>';
    const src = it.__py ? (it.__it && it.__it.vod_pic) : posterUrl(it.Id);
    if (!it.__py || src) {
      const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = src || posterUrl(it.Id);
      img.onerror = () => { try { img.remove(); } catch (e) {} };
      b.querySelector('.sr-poster').prepend(img);
    }
    b.addEventListener('click', () => onItemClick(it, null));
    return b;
  }

  function drawSearch() {
    const st = $('#search-status');
    const all = (SE.items || []).slice();
    const okN = all.filter(it => isOkItem(it)).length;
    st.classList.remove('err');
    if (!all.length) {
      st.innerHTML = '没找到「' + esc(SE.q) + '」';
      $('#sr-src').innerHTML = ''; $('#sr-list').innerHTML = '';
      $('#search-more-wrap').classList.add('hidden');
      return;
    }
    st.innerHTML = '搜索到 <b>' + SE.total + '</b> 个结果' + (okN ? ' · 可播 <b style="color:#7ee0a0">' + okN + '</b> 部' : '') + ' · 左边选源，右边点片';
    // 左栏：源 + 数量
    const cnt = {};
    all.forEach(it => { const k = pySrcLabel(it); cnt[k] = (cnt[k] || 0) + 1; });
    if (SR.src && !cnt[SR.src]) SR.src = '';
    const srcBox = $('#sr-src'); srcBox.innerHTML = '';
    const mk = (label, n, key) => {
      const b = document.createElement('button'); b.type = 'button';
      b.className = 'sr-src-btn' + (SR.src === key ? ' on' : '');
      b.innerHTML = '<span>' + esc(label) + '</span><em>' + n + '</em>';
      b.addEventListener('click', () => { SR.src = key; drawSearch(); });
      return b;
    };
    srcBox.appendChild(mk('全部显示', all.length, ''));
    Object.keys(cnt).sort((x, y) => cnt[y] - cnt[x]).forEach(k => srcBox.appendChild(mk(k, cnt[k], k)));
    // 右栏：影片行（可播的排前）
    let list = SR.src ? all.filter(it => pySrcLabel(it) === SR.src) : all;
    list.sort((x, y) => (isOkItem(y) ? 1 : 0) - (isOkItem(x) ? 1 : 0));
    const box = $('#sr-list'); box.innerHTML = '';
    list.forEach(it => box.appendChild(srRow(it)));
    $('#search-more-wrap').classList.toggle('hidden', all.length >= SE.total);
  }

  let runSeq = 0;   // 搜索序号：新搜索开始后，旧搜索的迟到结果自动作废
  async function runSearch(q, isRetry) {
    q = (q || '').trim();
    if (!q) return;
    const mySeq = ++runSeq;
    SE.q = q;
    const st = $('#search-status');
    if (!isRetry) {
      SE.retry = 0; SE.items = []; SE.total = 0; SE.pyHits = []; SE.embyN = 0;
      SR.src = '';
      st.classList.remove('err');
      st.innerHTML = '搜索「' + esc(q) + '」…（全库搜索 + 本地源 + 查询可播性，约 10–40 秒）';
      $('#sr-list').innerHTML = '';
      $('#sr-src').innerHTML = '';
      $('#search-more-wrap').classList.add('hidden');
    }
    SE.loading = true;
    let pyHits = SE.pyHits || [], embyItems = [], embyTotal = null;
    const merge = () => {
      if (mySeq !== runSeq) return;
      SE.items = pyHits.concat(embyItems);
      SE.embyN = embyItems.length;
      SE.total = pyHits.length + (embyTotal != null ? embyTotal : embyItems.length);
      if (SE.items.length) drawSearch();
    };
    // 全库（Emby）和本地 PY 源同时搜；本地源谁先回谁先上屏（不因某一个源慢就把全部本地结果丢掉）
    const embyP = embyGet('/emby/Users/u1/Items?Recursive=true&SearchTerm=' + encodeURIComponent(q) + '&Limit=' + SE.limit, { ttl: 15000 })
      .then(d => { if (mySeq !== runSeq) return; embyItems = d.Items || []; embyTotal = d.TotalRecordCount; merge(); })
      .catch(e => { if (mySeq === runSeq) { st.classList.add('err'); st.textContent = '搜索失败：' + (e.message || e); } });
    const pyP = isRetry ? Promise.resolve() : pySearchAll(q, (part) => {
      if (mySeq !== runSeq) return;
      pyHits = part; SE.pyHits = part; merge();
    }).then(hits => { if (mySeq !== runSeq) return; pyHits = hits; SE.pyHits = hits; merge(); });
    await Promise.all([embyP, pyP]);
    if (mySeq !== runSeq) return;
    SE.loading = false;
    // 冷启动：可播性还在验证（全是 unknown）→ 每 5 秒重查全库，最多 8 次（本地源结果保留，不重搜）
    const unk = embyItems.some(it => it && it.Playable === undefined);
    const okN0 = embyItems.filter(isOkItem).length;
    SE.retry = SE.retry || 0;
    if (unk && okN0 === 0 && SE.retry < 8) {
      SE.retry++;
      st.innerHTML = (SE.total ? ('搜索到 <b>' + SE.total + '</b> 个结果') : '正在搜索') + ' · 正在验证可播性…（' + SE.retry + '/8）';
      setTimeout(() => { if (SE.q === q) runSearch(q, true); }, 5000);
    }
  }

  async function searchMore() {
    if (SE.loading || !SE.q) return;
    SE.loading = true;
    const pyPart = (SE.items || []).filter(it => it && it.__py);
    const embyPrev = (SE.items || []).slice(pyPart.length);
    try {
      const d = await embyGet('/emby/Users/u1/Items?Recursive=true&SearchTerm=' + encodeURIComponent(SE.q) + '&StartIndex=' + SE.embyN + '&Limit=' + SE.limit);
      const more = d.Items || [];
      SE.items = pyPart.concat(embyPrev.concat(more));
      SE.embyN = embyPrev.length + more.length;
      SE.total = pyPart.length + (d.TotalRecordCount != null ? d.TotalRecordCount : SE.embyN);
      drawSearch();
    } catch (e) {
      toast('加载更多失败：' + (e.message || e));
    } finally {
      SE.loading = false;
    }
  }

  let epCtx = null;   // 当前剧集上下文 { name, eps:[...], idx }：给「上一集/下一集」用

  function onItemClick(it, btn) {
    if (it && it.__py) {
      closeSearch();
      PY.src = it.__src;
      try { pyBuildTabs(it.__src); } catch (e) {}
      $('#py-modal').classList.remove('hidden');
      pyDetail(it.__it);
      return;
    }
    if (it.Type === 'Series') { loadEpisodes(it); return; }
    epCtx = null;
    embyPlay(it, '', btn);
  }

  async function loadEpisodes(item) {
    // 从搜索弹窗点剧集：切到片库弹窗显示剧集列表
    if (!$('#search-modal').classList.contains('hidden')) { closeSearch(); openSource(); }
    E.mode = 'episodes'; E.seriesItem = item;
    embySetStatus('《' + esc(item.Name) + '》读取剧集中…');
    try {
      let d = await embyGet('/emby/Shows/' + encodeURIComponent(item.Id) + '/Episodes?UserId=u1', { ttl: 30000 });
      let eps = d.Items || [];
      if (!eps.length) {
        d = await embyGet('/emby/Users/u1/Items?ParentId=' + encodeURIComponent(item.Id) + '&Recursive=true&Limit=100', { ttl: 30000 });
        eps = d.Items || [];
      }
      const grid = $('#emby-grid');
      grid.style.display = 'block';
      grid.innerHTML = '';
      $('#emby-more-wrap').classList.add('hidden');
      if (!eps.length) { embySetStatus('这部剧暂时取不到剧集，换一部试试', true); return; }
      epCtx = { name: item.Name, eps: eps, idx: -1 };
      eps.forEach((ep, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'ep-card';
        const num = (ep.ParentIndexNumber != null && ep.IndexNumber != null)
          ? ('S' + ep.ParentIndexNumber + 'E' + ep.IndexNumber) : ('第' + (i + 1) + '集');
        b.innerHTML = '<span class="ep-num">' + esc(num) + '</span>' +
          '<span class="ep-name">' + esc(ep.Name || ('第 ' + (i + 1) + ' 集')) + '</span>' +
          '<span class="ep-state">▶</span>';
        b.addEventListener('click', () => { if (epCtx) epCtx.idx = i; embyPlay(ep, item.Name, b); });
        grid.appendChild(b);
      });
      embySetStatus('《' + esc(item.Name) + '》共 <b>' + eps.length + '</b> 集 · 点一集开始看');
    } catch (e) {
      embySetStatus('读取剧集失败：' + esc(e.message || e), true);
    }
  }

  async function embyPlay(item, parentName, btn) {
    if (btn) btn.classList.add('busy');
    const base = embyBase();
    const statusEl = $('#emby-status');
    const prevStatus = statusEl ? statusEl.innerHTML : '';
    if (statusEl) { statusEl.classList.remove('err'); statusEl.innerHTML = '<b>正在解析片源…</b>（3–8 秒，片源服务器在找可播地址）'; }
    try {
      const d = await embyGet('/emby/Items/' + encodeURIComponent(item.Id) + '/PlaybackInfo', { noCache: true });
      const ms = d.MediaSources || [];
      if (!ms.length || (d.ErrorCode && d.ErrorCode !== 'Success')) {
        // 上游没有可播源：当场把它标成不可播并从列表里剔除（不用等后台预检跑完），免得反复点
        try {
          (E.items || []).forEach(x => { if (x && x.Id === item.Id) x.Playable = false; });
          if (E.mode === 'lib') renderItems(E.items, false);
          let hit = false;
          (SE.items || []).forEach(x => { if (x && x.Id === item.Id) { x.Playable = false; hit = true; } });
          if (hit && !$('#search-modal').classList.contains('hidden')) drawSearch();
        } catch (e2) {}
        toast('这部拿不到可播地址（' + (d.ErrorCode || '无片源') + '），换一部试试', 3200);
        return;
      }
      const m = ms[0];
      let url = m.DirectStreamUrl || m.Path || '';
      if (!url) { toast('片源没返回播放地址'); return; }
      if (url.charAt(0) === '/') url = base + url;
      const name = item.Name || '视频';
      const title = (parentName && parentName !== name && name.indexOf(parentName) < 0) ? parentName + ' · ' + name : name;
      const isM3U8 = /m3u8|mpegurl/i.test(url + ' ' + (m.Container || ''));
      const mkv = (m.Container || '').toLowerCase() === 'mkv';
      if (mkv) toast('MKV 片源：正在转封装成 MP4 试试（HEVC 视频要设备支持才能播）', 3200);
      S.lastEmbyItem = { Id: item.Id, Name: name, m3u8: isM3U8 }; S.embyRetried = false;
      // 有真实后端 → 走 /stream 服务端代理（防签名过期/403/CORS）；本地标签模式 → 直连
      let vurl, vkind;
      if (S.local) {
        vurl = url;
        vkind = isM3U8 ? 'hls' : 'auto';
      } else {
        vurl = '/stream?i=' + encodeURIComponent(item.Id) + (isM3U8 ? '&c=m3u8' : '');
        // APK 里 MKV 走服务端转封装（音频转 AAC 才有声音）；标成 kind='mkv'
        vkind = isM3U8 ? 'hls' : (mkv ? 'mkv' : 'auto');
      }
      if (!S.joined) {
        // 从首页直接选片：记下这部片，自动进房，进房成功后马上开播
        pendingVideo = { url: vurl, title: title.slice(0, 110), kind: vkind };
        closeSource();
        closeSearch();
        enterRoom();
        return;
      }
      send({ t: 'video', video: { url: vurl, title: title.slice(0, 110), kind: vkind } });
      closeSource();
      closeSearch();
    } catch (e) {
      toast('解析片源失败：' + (e.message || e), 3200);
    } finally {
      if (btn) btn.classList.remove('busy');
      if (statusEl) statusEl.innerHTML = prevStatus;
    }
  }

  function switchSrcTab(name) {
    $$('.src-tab').forEach(t => t.classList.toggle('active', t.dataset.srcTab === name));
    $('#src-pane-emby').classList.toggle('hidden', name !== 'emby');
    $('#src-pane-direct').classList.toggle('hidden', name !== 'direct');
    if (name === 'direct') setTimeout(() => $('#src-url').focus(), 80);
  }
  $$('.src-tab').forEach(t => t.addEventListener('click', () => switchSrcTab(t.dataset.srcTab)));
  $('#btn-emby-connect').addEventListener('click', embyConnect);
  $('#emby-base').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); embyConnect(); } });
  $('#btn-emby-more').addEventListener('click', embyMore);
  // 独立搜索弹窗
  $('#btn-search').addEventListener('click', openSearch);
  const lndSearch = $('#landing-search');
  if (lndSearch) lndSearch.addEventListener('click', openSearch);
  const lndSource = $('#landing-source');
  if (lndSource) lndSource.addEventListener('click', openSource);
  // ---- 一起看 · 创建房间弹窗（不在主页上显示表单，点「🎉 一起看」才弹） ----
  let crPick = null, pendingCreateItem = null, pendingCreateUrl = null;

  function crOpen() {
    const nm = '游客' + Math.floor(Math.random() * 9000 + 1000) + ' 的放映厅';
    $('#cr-name').value = LS.get('roomTitle', '') || nm;
    $('#cr-pass').value = '';
    $('#cr-q').value = '';
    $('#cr-url').value = '';
    $('#cr-results').innerHTML = '';
    $('#cr-picked').classList.add('hidden');
    crPick = null; crState = null; crSeq++; clearInterval(window.__crTick);
    crSetStatus('');
    crTab('search');
    $('#create-modal').classList.remove('hidden');
  }
  function crClose() { $('#create-modal').classList.add('hidden'); }
  function crTab(name) {
    Array.from(document.querySelectorAll('.cr-tab')).forEach(t => t.classList.toggle('active', t.dataset.crTab === name));
    $('#cr-pane-search').classList.toggle('hidden', name !== 'search');
    $('#cr-pane-link').classList.toggle('hidden', name !== 'link');
  }
  Array.from(document.querySelectorAll('.cr-tab')).forEach(t => t.addEventListener('click', () => crTab(t.dataset.crTab)));

  let crSearchTimer = null, crRetry = 0, crSeq = 0, crState = null;
  function crSetStatus(txt) { const el = $('#cr-status'); if (el) el.textContent = txt || ''; }

  // 创建弹窗的搜索结果：本地 PY 源排最前，其次是可播的全库片，最后才是未验证 / 播不了的
  function crDraw() {
    const st = crState; if (!st) return;
    const box = $('#cr-results'); if (!box) return;
    box.className = 'cr-results cr-grid';
    const embyAll = st.emby || [];
    const embyShow = embyAll.filter(it => it && !(it.Playable === false && !isOkItem(it)));
    const rank = it => (it.__py ? 0 : (isOkItem(it) ? 1 : 2));
    const all = st.py.concat(embyShow).sort((a, b) => rank(a) - rank(b));
    box.innerHTML = '';
    if (!all.length) {
      if (st.done) {
        const d = document.createElement('div'); d.className = 'cr-picked'; d.style.gridColumn = '1/-1';
        d.textContent = '没搜到「' + esc(st.q) + '」' + (st.embyUnknown ? '（还在验证可播性，稍等…）' : '');
        box.appendChild(d);
      }
      return;
    }
    all.slice(0, 24).forEach(it => {
      const off = (it.Playable === false && !isOkItem(it));
      const picked = crPick && crPick.Id === it.Id && (crPick.__src || '') === (it.__src || '');
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ci' + (off ? ' off' : '') + (picked ? ' on' : '');
      const badge = it.__py ? ('py·' + (it.__src || '')) : (it.Type === 'Series' ? '剧集' : (it.Type === 'Episode' ? '单集' : ''));
      b.innerHTML =
        '<span class="ci-poster"><span class="ci-ph">🎞️</span>' +
        (badge ? '<span class="ci-badge">' + esc(String(badge).slice(0, 10)) + '</span>' : '') +
        (off ? '<span class="ci-off-tag">✕ 播不了</span>' : '') + '</span>' +
        '<span class="ci-name">' + esc(clip(it.Name || '未命名', 26)) + '</span>';
      const img = document.createElement('img');
      img.loading = 'lazy'; img.alt = '';
      const psrc = it.__py ? (it.__it && it.__it.vod_pic) : posterUrl(it.Id);
      if (psrc) img.src = psrc;
      img.onerror = () => { try { img.remove(); } catch (e) {} };
      b.querySelector('.ci-poster').prepend(img);
      b.addEventListener('click', () => {
        crPick = it; pendingCreateUrl = null;
        Array.from(box.children).forEach(c => c.classList.remove('on'));
        b.classList.add('on');
        $('#cr-picked').classList.remove('hidden');
        $('#cr-picked').textContent = '已选：《' + (it.Name || '') + '》' + (it.__py ? '（本地源 · 进房后选集数播放）' : '');
      });
      box.appendChild(b);
    });
    if (all.length > 24) {
      const d = document.createElement('div'); d.className = 'cr-picked'; d.style.gridColumn = '1/-1';
      d.textContent = '还有 ' + (all.length - 24) + ' 条（返回主搜索可看全部）';
      box.appendChild(d);
    }
  }

  async function crSearch(isRetry) {
    const q = ($('#cr-q').value || '').trim();
    if (!q) return;
    const mySeq = ++crSeq;
    if (!isRetry) {
      crRetry = 0;
      crState = { q: q, py: [], emby: null, embyUnknown: false, done: false, t0: Date.now() };
      $('#cr-results').innerHTML = '';
      crSetStatus('搜索中… 已 0 秒（全库 + 本地源）');
      clearInterval(window.__crTick);
      window.__crTick = setInterval(() => {
        if (mySeq !== crSeq || !crState || crState.done) { clearInterval(window.__crTick); return; }
        crSetStatus('搜索中… 已 ' + Math.round((Date.now() - crState.t0) / 1000) + ' 秒（全库 + 本地源）' +
          (crState.py.length ? ' · 本地源已找到 ' + crState.py.length + ' 条' : ''));
      }, 1000);
    } else {
      clearInterval(window.__crTick);
      if (!crState || crState.q !== q) return;
      crState.done = false;
    }
    const st = crState;
    // 全库（Emby）和本地 PY 源同时搜：谁先回谁先上屏，不再因为一个慢源把本地结果全丢掉
    const embyP = embyGet('/emby/Users/u1/Items?Recursive=true&SearchTerm=' + encodeURIComponent(q) + '&Limit=20', { ttl: 15000 })
      .then(d => {
        if (mySeq !== crSeq) return;
        st.emby = d.Items || [];
        st.embyUnknown = st.emby.some(it => it && it.Playable === undefined);
        crDraw();
      })
      .catch(() => { if (mySeq !== crSeq) return; st.emby = st.emby || []; st.embyErr = true; crDraw(); });
    const pyP = isRetry ? Promise.resolve() : pySearchAll(q, (part) => {
      if (mySeq !== crSeq) return;
      st.py = part; crDraw();
      if (!st.done) crSetStatus('搜索中… 已 ' + Math.round((Date.now() - st.t0) / 1000) + ' 秒（全库 + 本地源）· 本地源已找到 ' + part.length + ' 条');
    }).then(hits => { if (mySeq !== crSeq) return; st.py = hits; crDraw(); });
    await Promise.all([embyP, pyP]);
    if (mySeq !== crSeq) return;
    st.done = true;
    clearInterval(window.__crTick);
    crDraw();
    const embyAll = st.emby || [];
    const embyShow = embyAll.filter(it => it && !(it.Playable === false && !isOkItem(it)));
    const pyN = st.py.length;
    const embyOk = embyAll.filter(isOkItem).length;
    const total = pyN + embyShow.length;
    const base = st.embyErr && !pyN
      ? '搜索失败：全库连不上，本地源也没结果'
      : ('搜索到 ' + total + ' 条' + (pyN ? '（本地源 ' + pyN + ' 条，排最前）' : ''));
    // 冷启动：全库条目还没验证可播性 → 每 5 秒只重查全库，最多 8 次（本地源结果保留，不重搜）
    if (st.embyUnknown && embyOk === 0 && embyAll.length && crRetry < 8) {
      crRetry++;
      crSetStatus(base + ' · 正在验证可播性…（' + crRetry + '/8）');
      setTimeout(() => { if (crState === st && (($('#cr-q') || {}).value || '').trim() === q) crSearch(true); }, 5000);
    } else {
      crSetStatus(base);
    }
  }
  var $qEl = $('#cr-q');
  if ($qEl) {
    $qEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); crSearch(); } });
    $qEl.addEventListener('input', () => { clearTimeout(crSearchTimer); if (($qEl.value || '').trim().length >= 2) crSearchTimer = setTimeout(crSearch, 700); });
  }

  $('#btn-do-create').addEventListener('click', () => {
    const title = ($('#cr-name').value || '').trim();
    const pass = ($('#cr-pass').value || '').trim();
    const url = ($('#cr-url').value || '').trim();
    if (pass && !/^\d{6}$/.test(pass)) { toast('房间密码要 6 位数字（也可留空）', 2600); return; }
    S.roomTitle = title; S.roomPass = pass;
    LS.set('roomTitle', title);
    try { SS.set('roomTitle', title); SS.set('roomPass', pass); } catch (e) {}
    $('#in-name').value = '游客' + Math.floor(Math.random() * 9000 + 1000);
    $('#in-room').value = randRoom(4);
    pendingCreateItem = crPick; pendingCreateUrl = url;
    crClose();
    enterRoom();
  });
  $('#btn-cancel-create').addEventListener('click', crClose);
  $('#btn-close-create').addEventListener('click', crClose);
  $('#create-modal').addEventListener('click', (e) => { if (e.target.id === 'create-modal') crClose(); });

  const lndJoin = $('#landing-join');
  if (lndJoin) lndJoin.addEventListener('click', crOpen);

  // ---- 首页「影视」区：往下滑看海报行（不用进房） ----
  let homeRowsTried = false, homeRetryTimer = null, homeRetries = 0, homePasses = 0;
  async function loadHomeRows() {
    if (homeRowsTried) return;
    homeRowsTried = true;
    const box = $('#home-rows');
    if (!box) return;
    try {
      try { await embyEnsure(); } catch (e) {}
      const views = await embyGet('/emby/UserViews', { ttl: 300000 });
      const all = (views.Items || []).filter(x => x.CollectionType !== 'playlists' && x.CollectionType !== 'boxsets');
      // 排序：4K专区 → 其它 py 源 → 其它（免扫4K 等）→ MediaHub 基础库 lib:*（123pan 常 403，放最后）
      const k4 = all.filter(l => /^pyv:k4zone:/.test(l.Id || ''));
      const otherPy = all.filter(l => /^pyv:/.test(l.Id || '') && !/^pyv:k4zone:/.test(l.Id || ''));
      const rest = all.filter(l => !/^pyv:/.test(l.Id || '') && !/^lib:/.test(l.Id || ''));
      const bases = all.filter(l => /^lib:/.test(l.Id || ''));
      // 交错混排（4K专区 / 其它 py / 免扫4K 各取一条轮着来）——某个源挂了不至于整页全灰
      const inter = [];
      const pools = [k4.slice(), otherPy.slice(), rest.slice()];
      while (inter.length < 12 && pools.some(p => p.length)) {
        for (const p of pools) { if (p.length && inter.length < 12) inter.push(p.shift()); }
      }
      const cands = inter.concat(bases).slice(0, 12);
      // 并行请求（串行 12 个库 × 每个等预检 10s = 页面卡在「正在加载」两分钟）
      const res = await Promise.all(cands.map(lib =>
        embyGet('/emby/Users/u1/Items?ParentId=' + encodeURIComponent(lib.Id) + '&Recursive=true&StartIndex=0&Limit=16&Fields=Overview', { ttl: 120000 })
          .then(d => ({ lib, d })).catch(() => null)));
      box.innerHTML = '';
      let rows = 0, unknownSeen = false;
      // 行排序：有可播条目的行排最前（按可播数降序）；整行都播不了的排后面
      const rowData = [];
      for (const r of res) {
        if (!r || !r.d) continue;
        const allItems = r.d.Items || [];
        if (allItems.some(it => it && it.Id && it.Playable === undefined)) unknownSeen = true;
        // 行内：可播的排前面（稳定排序），其余保持原顺序
        const items = allItems.slice().sort((a, b) => (isOkItem(b) ? 1 : 0) - (isOkItem(a) ? 1 : 0)).slice(0, 14);
        if (!items.length) continue;
        rowData.push({ lib: r.lib, items, ok: items.filter(it => isOkItem(it)).length });
      }
      rowData.sort((a, b) => b.ok - a.ok);
      for (const rd of rowData) {
        const row = document.createElement('div'); row.className = 'home-row';
        const t = document.createElement('div'); t.className = 'hr-title'; t.textContent = rd.lib.Name || '片库';
        const sc = document.createElement('div'); sc.className = 'hr-scroll';
        rd.items.forEach(it => sc.appendChild(makeCard(it)));
        row.appendChild(t); row.appendChild(sc);
        box.appendChild(row);
        rows++;
        if (rows >= 7) break;
      }
      if (rows) {
        // 预检可能还没跑完（可播的会慢慢补上并排到前面）→ 隔 8 秒再刷一轮，最多 3 轮
        if (homePasses < 4) {
          homePasses++; homeRowsTried = false;
          clearTimeout(homeRetryTimer);
          homeRetryTimer = setTimeout(() => { try { loadHomeRows(); } catch (e) {} }, 5000);
        }
        return;
      }
      if (unknownSeen && homeRetries < 6) {
        homeRetries++;
        box.innerHTML = '<div class="home-row-empty">正在验证片源能不能播…（' + homeRetries + '/6）</div>';
        homeRowsTried = false;
        clearTimeout(homeRetryTimer);
        homeRetryTimer = setTimeout(() => { try { loadHomeRows(); } catch (e) {} }, 4000);
        return;
      }
      box.innerHTML = '<div class="home-row-empty">片库暂时连不上（或没有可播内容）—— 可点右上角「🔍 搜索」试试</div>';
    } catch (e) {
      box.innerHTML = '<div class="home-row-empty">片库暂时连不上 —— 可点右上角「🔍 搜索」试试</div>';
    }
  }
  setTimeout(() => { try { loadHomeRows(); } catch (e) {} }, 300);
  const btnEmptySearch = $('#btn-empty-search');
  if (btnEmptySearch) btnEmptySearch.addEventListener('click', openSearch);
  $('#btn-close-search').addEventListener('click', closeSearch);
  $('#search-modal').addEventListener('click', (e) => { if (e.target.id === 'search-modal') closeSearch(); });
  $('#btn-search-go').addEventListener('click', () => runSearch($('#search-input').value));
  $('#search-input').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runSearch($('#search-input').value); } });
  $('#btn-search-more').addEventListener('click', searchMore);

  // ------------------------------------------------------------------ 本地模式（没有服务器时，同浏览器多标签页互联）
  const LOCAL_COLORS = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#9775fa', '#f783ac'];
  function hashCode(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0; return h; }
  function uid() { return Math.random().toString(16).slice(2, 10); }

  function startLocal(fromFail) {
    if (S.local) return;
    S.local = true; S.connected = true; S.joined = true; S.offset = 0;
    S.joinedAt = Date.now() / 1000;
    S.me = { cid: cid, name: LS.get('name', '观众'), color: LOCAL_COLORS[Math.abs(hashCode(cid)) % LOCAL_COLORS.length] };
    S.peers = {}; S.chatLog = [];
    setNet('本地模式', 'ok');
    $('#chatlist').innerHTML = '';
    const tip = fromFail
      ? '没连上服务器，已进入本地模式（只能同一浏览器多标签同步）。部署 server.py 后即可跨设备一起看 🍿'
      : '本地预览模式：没有后端服务器。同一浏览器再开一个标签页、输入房间号 ' + S.room + ' 就能看到同步效果 🍿';
    addChatDom({ id: uid(), cid: 'system', kind: 'system', text: tip, ts: Date.now() / 1000 });
    try {
      S.ch = new BroadcastChannel('wp:' + S.room);
      S.ch.onmessage = (e) => localReceive(e.data);
    } catch (e) { toast('这个浏览器不支持本地多标签同步'); }
    refreshLocalMembers();
    localBeacon();
    clearInterval(S.beaconTimer); clearInterval(S.pruneTimer);
    S.beaconTimer = setInterval(localBeacon, 2500);
    S.pruneTimer = setInterval(pruneLocalPeers, 4000);
    updateEmptyState();
    if (fromFail) toast('没连上服务器，已切到本地模式（仅同一浏览器多标签可用）', 3200);
  }

  function stopLocal() {
    if (S.ch) { try { S.ch.postMessage({ k: 'bye', cid: cid }); S.ch.close(); } catch (e) {} S.ch = null; }
    clearInterval(S.beaconTimer); clearInterval(S.pruneTimer);
    S.local = false; S.peers = {}; S.chatLog = []; S.joined = false; S.connected = false;
  }

  function localRaw(p) { if (S.ch) { try { S.ch.postMessage(p); } catch (e) {} } }
  function localBeacon() {
    if (!S.ch) return;
    localRaw({ k: 'hi', m: { cid: cid, name: S.me.name, color: S.me.color, joined: S.joinedAt }, probe: true });
  }
  function pruneLocalPeers() {
    const now = Date.now(); let changed = false;
    for (const k of Object.keys(S.peers)) {
      if (now - S.peers[k].last > 7000) { delete S.peers[k]; changed = true; }
    }
    if (changed) refreshLocalMembers();
  }
  function refreshLocalMembers() {
    if (!S.local) return;
    const list = [{ cid: cid, name: S.me.name, color: S.me.color, joined: S.joinedAt, host: false, idle: false }];
    Object.values(S.peers).forEach(p => list.push({ cid: p.cid, name: p.name, color: p.color, joined: p.joined, host: false, idle: false }));
    list.sort((a, b) => a.joined - b.joined);
    if (list.length) list[0].host = true;
    onMembers(list);
  }

  function localSend(o) {
    const t = o.t;
    if (t === 'chat') {
      const msg = { id: uid(), cid: cid, name: S.me.name, color: S.me.color, kind: 'chat', text: o.text, ts: Date.now() / 1000 };
      onChat(msg);
      localRaw({ k: 'chat', msg: msg });
    } else if (t === 'reaction') {
      spawnEmoji(o.emoji, o.x, S.me.name);
      localRaw({ k: 'react', emoji: o.emoji, x: o.x, name: S.me.name });
    } else if (t === 'typing') {
      localRaw({ k: 'typing', cid: cid, name: S.me.name, on: !!o.on });
    } else if (t === 'video') {
      if (S.control === 'host' && S.host !== cid) { toast('只有房主能切换片源'); return; }
      S.play = { playing: false, time: 0, rate: 1, ts: Date.now() / 1000 };
      onVideoMsg({ video: o.video, by: S.me.name });
      const sm = { id: uid(), cid: 'system', kind: 'system', text: S.me.name + ' 换片了：' + String(o.video.title || o.video.url).slice(0, 60), ts: Date.now() / 1000 };
      onChat(sm); localRaw({ k: 'chat', msg: sm });
      localRaw({ k: 'video', video: o.video, by: S.me.name, byCid: cid });
    } else if (t === 'ctl') {
      if (S.control === 'host' && S.host !== cid) { toast('当前是「房主控制」模式'); return; }
      syncNow(true);
      localRaw({ k: 'ctl', action: o.action, by: S.me.name, byCid: cid, playing: S.play.playing, time: expectedTime(), rate: S.play.rate, ts: Date.now() / 1000 });
    } else if (t === 'room') {
      if (S.host !== cid) { toast('只有房主能改这个设置'); return; }
      S.control = o.control; renderControl();
      localRaw({ k: 'room', control: o.control, byCid: cid });
    }
  }

  function localReceive(p) {
    if (!S.local || !p || !p.k) return;
    switch (p.k) {
      case 'hi': {
        if (!p.m || p.m.cid === cid) return;
        const known = !!S.peers[p.m.cid];
        S.peers[p.m.cid] = { cid: p.m.cid, name: p.m.name, color: p.m.color, joined: p.m.joined, last: Date.now() };
        if (!known) {
          if (p.probe) {
            localRaw({ k: 'hi', m: { cid: cid, name: S.me.name, color: S.me.color, joined: S.joinedAt }, probe: false });
            if (S.chatLog.length) localRaw({ k: 'hist', chat: S.chatLog.slice(-40) });
            if (S.video) localRaw({ k: 'state', video: S.video, play: { playing: S.play.playing, time: expectedTime(), rate: S.play.rate, ts: Date.now() / 1000 } });
          } else {
            localRaw({ k: 'hist_req' });
          }
          refreshLocalMembers();
        }
        break;
      }
      case 'hist_req': if (S.chatLog.length) localRaw({ k: 'hist', chat: S.chatLog.slice(-40) }); break;
      case 'hist':
        (p.chat || []).forEach(m => { if (!m.id || !S.chatLog.some(x => x.id === m.id)) onChat(m); });
        scrollChat(true);
        break;
      case 'state':
        if (p.video && !S.video) onVideoMsg({ video: p.video, by: '', silent: true });
        if (p.play) {
          S.play = { playing: !!p.play.playing, time: +p.play.time || 0, rate: +p.play.rate || 1, ts: +p.play.ts || Date.now() / 1000 };
          syncNow(true);
        }
        break;
      case 'bye': delete S.peers[p.cid]; refreshLocalMembers(); break;
      case 'chat': onChat(p.msg); break;
      case 'ctl':
        if (S.control === 'host' && S.host !== p.byCid) break;
        onCtl(p);
        break;
      case 'video':
        if (S.control === 'host' && S.host !== p.byCid) break;
        toast('🎬 ' + p.by + ' 换了片源：' + (p.video.title || '…'), 2600);
        onVideoMsg({ video: p.video, by: p.by });
        break;
      case 'react': spawnEmoji(p.emoji, p.x, p.name); break;
      case 'typing': onTyping({ cid: p.cid, name: p.name, on: p.on }); break;
      case 'room': S.control = p.control; renderControl(); break;
    }
  }

  // 原生播放器里的「上一集 / 下一集」按钮 → AndroidNative 调这个
  // 「☰ 选集」：把当前剧集的集数列表交给原生弹窗（AlertDialog）
  window.__openEpisodes = function () {
    if (!epCtx || !epCtx.eps || !epCtx.eps.length) { toast('当前不是剧集，没有选集', 2000); return; }
    const names = epCtx.eps.map((e, i) => (e.Name || ('第 ' + (i + 1) + ' 集'))).join('\n');
    try { AndroidNative.showEpisodes(names); } catch (e) {}
  };
  window.__epPick = function (i) {
    if (!epCtx || !epCtx.eps || !epCtx.eps[i]) return;
    epCtx.idx = i;
    const ep = epCtx.eps[i];
    embyPlay(ep, epCtx.name, null);
    toast('⏯ 切到 ' + (ep.Name || ('第 ' + (i + 1) + ' 集')), 2000);
  };
  // 安卓返回键（非播放器时）→ 先关弹窗，再回首页；都没有则由 App 提示「再按一次退出」
  // 安卓原生「💬 聊天」按钮 / 返回网页时调：直接打开聊天抽屉（手机上是底部抽屉）
  window.__openChatDrawer = function () { try { openSide('chat'); } catch (e) {} };
  // 回到原生播放器（网页上浮动的「🎬 看视频」按钮用）
  window.__showNativePlayer = function () { try { AndroidNative.showPlayer(); } catch (e) {} };

  // APK 里：视频由原生 ExoPlayer 播放，网页上给一个「🎬 看视频」浮钮回到播放器
  (function nativeWatchFab() {
    if (!NATIVE) return;
    const b = document.createElement('button');
    b.id = 'native-watch-fab';
    b.type = 'button';
    b.className = 'native-watch-fab';
    b.textContent = '🎬 看视频';
    b.addEventListener('click', () => { try { AndroidNative.showPlayer(); } catch (e) {} });
    document.body.appendChild(b);
  })();

  window.__onNativeBack = function () {
    const hidden = (sel) => { const el = document.querySelector(sel); return !el || el.classList.contains('hidden'); };
    if (!hidden('#create-modal')) { crClose(); return; }
    if (!hidden('#search-modal')) { closeSearch(); return; }
    if (!hidden('#source-modal')) { closeSource(); return; }
    if (!hidden('#room')) { const b = $('#btn-home'); if (b) b.click(); return; }
  };
  window.__epStep = function (dir) {
    if (!epCtx || !epCtx.eps || !epCtx.eps.length) { toast('当前不是剧集，没有上一集/下一集', 2000); return; }
    let ni = (epCtx.idx < 0 ? 0 : epCtx.idx) + (dir > 0 ? 1 : -1);
    if (ni < 0) { toast('已经是第一集了', 1800); return; }
    if (ni >= epCtx.eps.length) { toast('已经是最后一集了', 1800); return; }
    epCtx.idx = ni;
    const ep = epCtx.eps[ni];
    embyPlay(ep, epCtx.name, null);
    toast('⏯ 切到 ' + (ep.Name || ('第 ' + (ni + 1) + ' 集')), 2000);
  };

  // ------------------------------------------------------------------ PY 源（APK=内置 Python；网页=服务器 /api/py/*）
  const PYB = (window.PySrc && typeof window.PySrc.ping === 'function') ? window.PySrc : null;
  let PYS = false;   // 网页版：服务器端能跑 py
  const PY = { src: 'junso', cats: [], tid: '', items: [] };
  function pyShowBtn() { const pb = $('#landing-py'); if (pb) pb.style.display = ''; }
  if (PYB) pyShowBtn();
  (async function pyDetect() {
    if (PYB) return;
    try { const r = await fetch('/api/py/sources?_=' + Date.now()); if (r.ok) { PYS = true; pyShowBtn(); } } catch (e) {}
  })();

  // APK 异步桥：Java 的 pyAsync(id, fn, argsJson) 跑完回调 window.__pyCb(id, 结果文本) → 不阻塞网页
  const _pyWaiters = {};
  let _pySeq = 0;
  window.__pyCb = function (id, text) {
    const w = _pyWaiters[id]; if (!w) return;
    delete _pyWaiters[id];
    w.resolve(text == null ? '' : String(text));
  };
  function pyBridgeRaw(fn, args) {
    return new Promise((resolve) => {
      if (!PYB) { resolve('{"error":"no bridge"}'); return; }
      if (typeof PYB.pyAsync !== 'function') {   // 老版本 APK：同步调，包一层
        try { resolve(String(PYB[fn](...args))); } catch (e) { resolve('{"error":"' + String(e).replace(/"/g, "'") + '"}'); }
        return;
      }
      const id = 'p' + (++_pySeq);
      _pyWaiters[id] = { resolve: resolve };
      try { PYB.pyAsync(id, fn, JSON.stringify(args || [])); }
      catch (e) { delete _pyWaiters[id]; resolve('{"error":"' + String(e).replace(/"/g, "'") + '"}'); }
      setTimeout(() => { if (_pyWaiters[id]) { delete _pyWaiters[id]; resolve('{"error":"timeout"}'); } }, 30000);
    });
  }
  async function pyCall(fn, ...args) {
    if (PYB) { try { return JSON.parse((await pyBridgeRaw(fn, args.map(String))) || '{}'); } catch (e) { return { error: String(e) }; } }
    try {
      const r = await fetch('/api/py/call?fn=' + fn + '&o=' + encodeURIComponent(JSON.stringify(args.map(String))) + '&_=' + Date.now());
      return await r.json();
    } catch (e) { return { error: String(e) }; }
  }
  async function pySources() {
    if (PYB) { try { return JSON.parse((await pyBridgeRaw('sources', [])) || '[]'); } catch (e) { return []; } }
    try { const r = await fetch('/api/py/sources?_=' + Date.now()); if (r.ok) return await r.json(); } catch (e) {}
    return [];
  }
  async function pyAddSrc(name, code) {
    if (PYB) { try { return JSON.parse((await pyBridgeRaw('add', [name, code])) || '{}'); } catch (e) { return { error: String(e) }; } }
    try {
      const r = await fetch('/api/py/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, code: code }) });
      return await r.json();
    } catch (e) { return { error: String(e) }; }
  }
  async function pyFetchText(url) {
    if (PYB) return await pyBridgeRaw('fetchText', [url]);
    try { const r = await fetch('/api/pyfetch?url=' + encodeURIComponent(url)); return await r.text(); } catch (e) { return 'ERR ' + e; }
  }

  async function pyBuildTabs(active) {
    const box = $('#py-src-tabs'); if (!box) return;
    let arr = await pySources();
    if (!arr || !arr.length) arr = [{ name: 'junso', title: '盘搜免登' }, { name: 'pomo', title: '4K原盘' }];
    box.innerHTML = '';
    arr.forEach(s2 => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'lib' + (s2.name === active ? ' active' : '');
      b.textContent = s2.title || s2.name;
      b.addEventListener('click', () => pySetSrc(s2.name));
      box.appendChild(b);
    });
  }
  async function pyOpen() { $('#py-modal').classList.remove('hidden'); await pyBuildTabs('junso'); await pySetSrc('junso'); }
  function pyClose() { $('#py-modal').classList.add('hidden'); }
  async function pySetSrc(name) {
    PY.src = name;
    const pq = $('#py-q'); if (pq) pq.value = '';
    await pyBuildTabs(name);
    $('#py-status').textContent = '读取分类…';
    $('#py-grid').innerHTML = ''; $('#py-eps').innerHTML = '';
    const h = await pyCall('home', name);
    PY.cats = h.class || [];
    if (h.error) { $('#py-status').textContent = '读取失败：' + h.error; return; }
    const cats = $('#py-cats'); cats.innerHTML = '';
    PY.cats.forEach(c => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'lib';
      b.textContent = c.type_name || c.type_id;
      b.addEventListener('click', () => pyLoad(c.type_id, 1));
      cats.appendChild(b);
    });
    if (PY.cats.length) await pyLoad(PY.cats[0].type_id, 1); else $('#py-status').textContent = '这个源没有分类';
  }
  function pyRenderGrid(items) {
    const g = $('#py-grid'); g.innerHTML = '';
    (items || []).forEach(it => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'ci';
      b.innerHTML = '<span class="ci-poster"><span class="ci-ph">🎞️</span></span>' +
        '<span class="ci-name">' + esc(clip(it.vod_name || '未命名', 26)) + '</span>';
      if (it.vod_pic) {
        const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = it.vod_pic;
        img.onerror = () => { try { img.remove(); } catch (e) {} };
        b.querySelector('.ci-poster').prepend(img);
      }
      b.addEventListener('click', () => pyDetail(it));
      g.appendChild(b);
    });
  }
  async function pyLoad(tid, pg) {
    PY.tid = tid;
    $('#py-status').textContent = '加载中…' + (PYB ? '（手机内爬虫）' : '（服务器端爬虫）');
    const r = await pyCall('lst', PY.src, tid, String(pg));
    if (r.error) { $('#py-status').textContent = '加载失败：' + r.error; return; }
    PY.items = r.list || [];
    $('#py-status').textContent = '共 ' + PY.items.length + ' 条 · ' + (PYB ? '手机内 Python 解析' : '服务器端 Python 解析');
    pyRenderGrid(PY.items);
  }
  async function pySearch() {
    const q = ($('#py-q').value || '').trim();
    if (!q) return;
    $('#py-eps').innerHTML = '';
    $('#py-status').textContent = '搜索「' + q + '」…（' + (PYB ? '手机内' : '服务器端') + ' Python 爬虫，可能要几秒）';
    const r = await pyCall('search', PY.src, q);
    if (r.error) { $('#py-status').textContent = '搜索失败：' + r.error; return; }
    const list = r.list || [];
    $('#py-status').textContent = list.length ? ('搜到 ' + list.length + ' 条（' + PY.src + '）') : ('「' + q + '」没搜到');
    pyRenderGrid(list);
  }
  async function pyDetail(it) {
    $('#py-status').textContent = '读取详情…（' + (it.vod_name || '') + '）';
    const d = await pyCall('detail', PY.src, String(it.vod_id));
    const v = (d.list || [])[0];
    if (!v) { $('#py-status').textContent = '详情失败：' + (d.error || '空'); return; }
    const froms = String(v.vod_play_from || '').split('$$');
    const urls = String(v.vod_play_url || '').split('$$');
    const box = $('#py-eps'); box.innerHTML = '';
    $('#py-status').textContent = '《' + (v.vod_name || it.vod_name || '') + '》· 选线路和集数（' + urls.length + ' 条线路）';
    urls.forEach((u, fi) => {
      const flag = froms[fi] || ('line' + fi);
      const eps = String(u || '').split('#').filter(Boolean).map(s2 => { const p = s2.split('$'); return { name: p[0] || '', pid: (p[1] || s2).trim() }; });
      if (!eps.length) return;
      const hdr = document.createElement('div'); hdr.className = 'hr-title'; hdr.style.padding = '8px 2px'; hdr.textContent = flag + '（' + eps.length + ' 集）';
      box.appendChild(hdr);
      eps.slice(0, 400).forEach(ep => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'ep-card';
        b.innerHTML = '<span class="ep-name">' + esc(clip(ep.name || ep.pid, 40)) + '</span><span class="ep-state">▶</span>';
        b.addEventListener('click', () => pyPlay(flag, ep.pid, v.vod_name || it.vod_name));
        box.appendChild(b);
      });
    });
  }
  async function pyPlay(flag, pid, name) {
    $('#py-status').textContent = '解析播放地址…（夸克免登，几秒钟）';
    const r = await pyCall('play', PY.src, flag, pid);
    if (!r.url) { $('#py-status').textContent = '解析失败：' + (r.msg || r.error || '无地址'); return; }
    pyClose();
    toast('▶ 播放 ' + (name || 'PY 源视频'), 2200);
    send({ t: 'video', video: { url: r.url, title: String(name || '视频').slice(0, 110), kind: 'auto' } });
  }

  // ---- 搜索本地 PY 源（内置 junso/pomo + 用户添加的 py/json 源）：APK 用 PySrc，网页用 /api/py ----
  // 每个源并行搜、谁先回谁先上屏（onPartial 每次有新结果就会被调用）。
  // 之前是 Promise.all + 总超时 16s：只要有一个源慢（pomo 要 17~18s），junso 已经搜到的结果也一起被扔掉。
  async function pySearchAll(q, onPartial) {
    let names = [];
    try { const arr = await pySources(); names = (arr || []).map(x => x.name); } catch (e) {}
    if (!names.length) return [];
    const out = [], seen = {};
    const info = { sources: names.length };
    const fire = () => { if (onPartial) { try { onPartial(out.slice(), info); } catch (e) {} } };
    const PER_SRC_MS = 20000;
    await Promise.all(names.map(nm => Promise.race([
      pyCall('search', nm, q).then(r => {
        if (!r || r.error) return;
        (r.list || []).slice(0, 12).forEach(it => {
          const key = nm + ':' + (it.vod_id || it.vod_name || '');
          if (seen[key]) return; seen[key] = 1;
          out.push({ Id: 'pyx:' + nm + ':' + (it.vod_id || Math.random()), Name: it.vod_name || it.name || '', Type: 'Movie',
                     __py: true, __src: nm, __it: it });
        });
        fire();
      }).catch(() => {}),
      new Promise(res => setTimeout(res, PER_SRC_MS))
    ])));
    return out;
  }

  const pyFileInp = $('#py-file'), pyJsonInp = $('#py-json');
  async function pyAfterAdd(msg) { $('#py-status').textContent = msg; await pyBuildTabs(PY.src); }
  const btnPyAdd = $('#btn-py-add');
  if (btnPyAdd && pyFileInp) btnPyAdd.addEventListener('click', () => pyFileInp.click());
  if (pyFileInp) pyFileInp.addEventListener('change', async () => {
    const files = Array.from(pyFileInp.files || []); if (!files.length) return;
    $('#py-status').textContent = '正在添加 ' + files.length + ' 个 py 文件…';
    let ok = 0, bad = [];
    for (const f of files) {
      let txt = ''; try { txt = await f.text(); } catch (e) {}
      const nm = (f.name.replace(/\.py$/i, '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 20) || ('src' + Math.floor(Math.random() * 999)));
      const r = await pyAddSrc(nm, txt);
      if (r && r.ok) ok++; else bad.push(f.name + '：' + ((r && r.error) || '失败'));
    }
    pyFileInp.value = '';
    await pyAfterAdd(ok ? ('✓ 已添加 ' + ok + ' 个 py 源' + (bad.length ? '；失败：' + bad.join(' / ') : '（点上方标签选它）')) : ('添加失败：' + bad.join(' / ')));
  });
  const btnPyAddJson = $('#btn-py-addjson');
  if (btnPyAddJson && pyJsonInp) btnPyAddJson.addEventListener('click', () => pyJsonInp.click());
  if (pyJsonInp) pyJsonInp.addEventListener('change', async () => {
    const f = (pyJsonInp.files || [])[0]; if (!f) return;
    $('#py-status').textContent = '解析 json 配置…';
    try {
      const j = JSON.parse(await f.text());
      const all = Array.isArray(j) ? j : (j.sites || j.site || []);
      // ① TVBox py 站点（type 3 且 api 是 .py）
      const pySites = all.filter(s2 => s2 && Number(s2.type) === 3 && /\.py(\?|$)/i.test(String(s2.api || '')));
      // ② 苹果CMS JSON API 站点（type 1/0 且 api 是 http 直链接口）→ 由内置 CMS 适配器来读
      const cmsSites = all.filter(s2 => s2 && (Number(s2.type) === 1 || Number(s2.type) === 0) &&
        /^https?:\/\//i.test(String(s2.api || '')) && !/\.(py|jar)(\?|$)/i.test(String(s2.api || '')));
      if (!pySites.length && !cmsSites.length) {
        $('#py-status').textContent = '这个 json 里没有可用的站点（只支持 type=3 的 py 站点和 type=1 的 CMS 接口；只有 jar 的配置不支持）';
        pyJsonInp.value = ''; return;
      }
      let ok = 0, bad = [], used = {};
      const uniq = (s2, i) => {
        let nm = String(s2.key || s2.name || ('src' + i)).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 20) || ('src' + i);
        if (used[nm]) nm = nm + '_' + i;
        used[nm] = 1; return nm;
      };
      for (let i = 0; i < pySites.length; i++) {
        const s2 = pySites[i]; const nm = uniq(s2, i);
        $('#py-status').textContent = '下载 py 源（' + (i + 1) + '/' + pySites.length + '）：' + (s2.key || s2.name || '') + ' …';
        const txt = await pyFetchText(String(s2.api));
        if (!txt || txt.indexOf('ERR ') === 0) { bad.push((s2.key || s2.name) + '：下载失败'); continue; }
        const r = await pyAddSrc(nm, txt);
        if (r && r.ok) ok++; else bad.push((s2.key || s2.name) + '：' + ((r && r.error) || '失败'));
      }
      for (let i = 0; i < cmsSites.length; i++) {
        const s2 = cmsSites[i]; const nm = 'cms' + uniq(s2, i);
        $('#py-status').textContent = '添加 CMS 接口（' + (i + 1) + '/' + cmsSites.length + '）：' + (s2.name || s2.key || '') + ' …';
        const r = await pyAddSrc(nm, JSON.stringify({ __cms: String(s2.api) }));
        if (r && r.ok) ok++; else bad.push((s2.name || s2.key) + '：' + ((r && r.error) || '失败'));
      }
      pyJsonInp.value = '';
      await pyAfterAdd('json 配置：添加了 ' + ok + ' 个源（py ' + pySites.length + ' / CMS ' + cmsSites.length + '）' + (bad.length ? '；失败 ' + bad.join(' / ') : '（点上方标签选它）'));
    } catch (e) {
      $('#py-status').textContent = 'json 解析失败：' + (e.message || e);
      pyJsonInp.value = '';
    }
  });

  const pyBtn = $('#landing-py');
  if (pyBtn) pyBtn.addEventListener('click', pyOpen);
  const pySearchBtn = $('#btn-py-search');
  if (pySearchBtn) pySearchBtn.addEventListener('click', pySearch);
  const pyQEl = $('#py-q');
  if (pyQEl) pyQEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); pySearch(); } });
  const pyCloseBtn = $('#btn-close-py');
  if (pyCloseBtn) pyCloseBtn.addEventListener('click', pyClose);

  // 调试句柄
  window.__wp = S;
})();
