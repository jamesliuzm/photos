(function () {
  'use strict';

  var CFG_KEY = 'liugy_admin_cfg';
  var UNLOCK_KEY = 'liugy_admin_unlocked';
  var LOCAL_KEY = 'liugy_local_photos';
  var INDEX_PATH = 'data/photos.json';
  var PHOTO_DIR = 'photos';

  var $ = function (id) { return document.getElementById(id); };

  var state = { photos: [], branch: '', busy: false };

  /* ---------------- 配置 ---------------- */
  function getCfg() {
    try { return JSON.parse(localStorage.getItem(CFG_KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function setCfg(cfg) { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); }
  function hasRepo() {
    var c = getCfg();
    return !!(c.owner && c.repo && c.token);
  }

  /* ---------------- 工具 ---------------- */
  function textToB64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function b64ToText(b64) {
    var bin = atob(String(b64).replace(/\s/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  async function sha256(str) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('当前环境不支持加密接口，请用 https 或 localhost 打开本页');
    }
    var buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }

  function makeId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function srcOf(p) { return p.src || (PHOTO_DIR + '/' + p.file); }

  function fmtDate(iso) {
    var d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function log(text, kind) {
    var ul = $('log');
    var li = document.createElement('li');
    li.textContent = text;
    if (kind) li.className = kind;
    ul.appendChild(li);
    while (ul.children.length > 40) ul.removeChild(ul.firstChild);
    ul.scrollTop = ul.scrollHeight;
  }

  function localPhotos() {
    try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]') || []; }
    catch (e) { return []; }
  }
  function saveLocal(list) { localStorage.setItem(LOCAL_KEY, JSON.stringify(list)); }

  /* ---------------- GitHub API ---------------- */
  async function gh(path, options) {
    options = options || {};
    var c = getCfg();
    var res = await fetch('https://api.github.com/repos/' + c.owner + '/' + c.repo + path, {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + c.token,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    if (!res.ok) {
      var detail = '';
      try {
        var j = await res.json();
        detail = j && j.message ? j.message : '';
      } catch (e) { /* 忽略解析失败 */ }
      var err = new Error('GitHub ' + res.status + (detail ? '：' + detail : ''));
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async function resolveBranch() {
    var c = getCfg();
    var tries = [];
    if (c.branch) tries.push(c.branch);
    ['main', 'master'].forEach(function (b) { if (tries.indexOf(b) === -1) tries.push(b); });

    for (var i = 0; i < tries.length; i++) {
      try {
        await gh('/git/ref/heads/' + encodeURIComponent(tries[i]));
        if (c.branch !== tries[i]) { c.branch = tries[i]; setCfg(c); }
        return tries[i];
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }
    throw new Error('找不到可用分支，请确认仓库已含初始提交（创建时勾选 Add a README）');
  }

  async function readRemoteIndex() {
    var branch = await resolveBranch();
    state.branch = branch;
    try {
      var file = await gh('/contents/' + INDEX_PATH + '?ref=' + encodeURIComponent(branch));
      var text = file && file.content ? b64ToText(file.content) : '';
      var list = JSON.parse(text || '[]');
      return Array.isArray(list) ? list : [];
    } catch (err) {
      if (err.status === 404) return [];
      throw err;
    }
  }

  // 一次提交写入/删除多个文件（Git Data API，避免每张照片一次提交）
  async function commit(additions, deletions, message) {
    var branch = state.branch || await resolveBranch();
    var ref = await gh('/git/ref/heads/' + encodeURIComponent(branch));
    var headSha = ref.object.sha;
    var headCommit = await gh('/git/commits/' + headSha);

    var tree = [];
    for (var i = 0; i < additions.length; i++) {
      var blob = await gh('/git/blobs', {
        method: 'POST',
        body: { content: additions[i].base64, encoding: 'base64' }
      });
      tree.push({ path: additions[i].path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    (deletions || []).forEach(function (p) {
      tree.push({ path: p, mode: '100644', type: 'blob', sha: null });
    });

    var newTree = await gh('/git/trees', {
      method: 'POST',
      body: { base_tree: headCommit.tree.sha, tree: tree }
    });
    var commitObj = await gh('/git/commits', {
      method: 'POST',
      body: { message: message, tree: newTree.sha, parents: [headSha] }
    });
    await gh('/git/refs/heads/' + encodeURIComponent(branch), {
      method: 'PATCH',
      body: { sha: commitObj.sha }
    });
  }

  /* ---------------- 图片压缩 ---------------- */
  function compressImage(file, maxEdge, quality) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();

      img.onload = function () {
        var longest = Math.max(img.naturalWidth, img.naturalHeight);
        var scale = Math.min(1, maxEdge / longest);
        var w = Math.max(1, Math.round(img.naturalWidth * scale));
        var h = Math.max(1, Math.round(img.naturalHeight * scale));

        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);

        URL.revokeObjectURL(url);
        var dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({ base64: dataUrl.split(',')[1], w: w, h: h });
      };

      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('无法读取图片：' + file.name));
      };

      img.src = url;
    });
  }

  /* ---------------- 上传 ---------------- */
  async function uploadFiles(fileList) {
    if (state.busy) return;
    var files = Array.prototype.slice.call(fileList).filter(function (f) {
      return /^image\//.test(f.type);
    });
    if (!files.length) { log('请选择图片文件。', 'warn'); return; }

    state.busy = true;
    $('dropzone').classList.add('is-over');
    try {
      if (!hasRepo()) { await uploadLocal(files); return; }

      log('读取仓库索引…');
      var existing = await readRemoteIndex();
      var additions = [];
      var entries = [];

      for (var i = 0; i < files.length; i++) {
        log('压缩 (' + (i + 1) + '/' + files.length + ') ' + files[i].name);
        var out = await compressImage(files[i], 2200, 0.86);
        var id = makeId();
        var name = id + '.jpg';
        additions.push({ path: PHOTO_DIR + '/' + name, base64: out.base64 });
        entries.push({
          id: id,
          file: name,
          caption: '',
          date: new Date().toISOString(),
          w: out.w,
          h: out.h
        });
      }

      var merged = entries.concat(existing);
      additions.push({ path: INDEX_PATH, base64: textToB64(JSON.stringify(merged, null, 2)) });

      log('提交到 GitHub…');
      await commit(additions, [], 'Add ' + files.length + ' photo(s)');
      state.photos = merged;
      renderList();
      log('已提交 ' + files.length + ' 张，GitHub Pages 约 30 秒后生效。', 'ok');
    } catch (err) {
      log('上传失败：' + err.message, 'err');
    } finally {
      state.busy = false;
      $('dropzone').classList.remove('is-over');
    }
  }

  async function uploadLocal(files) {
    var list = localPhotos();
    try {
      for (var i = 0; i < files.length; i++) {
        log('压缩 (' + (i + 1) + '/' + files.length + ') ' + files[i].name);
        var out = await compressImage(files[i], 1400, 0.8);
        list.unshift({
          id: makeId(),
          src: 'data:image/jpeg;base64,' + out.base64,
          caption: '',
          date: new Date().toISOString(),
          w: out.w,
          h: out.h
        });
      }
      saveLocal(list);
      state.photos = list;
      renderList();
      log('已存为本机草稿（仅本浏览器可见，可先用首页预览）。配置 GitHub 后重新上传即可公开发布。', 'warn');
    } catch (err) {
      var isQuota = /quota|exceed/i.test(String(err.name) + ' ' + String(err.message));
      log(isQuota
        ? '本机草稿空间不足，请减少数量或直接配置 GitHub 仓库。'
        : '上传失败：' + err.message, 'err');
    }
  }

  /* ---------------- 列表 ---------------- */
  function renderList() {
    var grid = $('photo-grid');
    grid.innerHTML = '';
    $('count').textContent = String(state.photos.length);
    $('list-empty').hidden = state.photos.length > 0;
    state.photos.forEach(function (p) { grid.appendChild(buildCard(p)); });
  }

  function buildCard(p) {
    var card = document.createElement('div');
    card.className = 'card';

    var thumb = document.createElement('div');
    thumb.className = 'card-thumb';
    var img = document.createElement('img');
    img.src = srcOf(p);
    img.alt = p.caption || '照片';
    img.loading = 'lazy';
    thumb.appendChild(img);

    var body = document.createElement('div');
    body.className = 'card-body';

    var cap = document.createElement('input');
    cap.className = 'card-caption';
    cap.type = 'text';
    cap.value = p.caption || '';
    cap.placeholder = '添加说明…';
    cap.maxLength = 120;
    cap.addEventListener('change', function () { saveCaption(p, cap.value.trim()); });

    var meta = document.createElement('div');
    meta.className = 'card-meta';
    var dateSpan = document.createElement('span');
    dateSpan.textContent = fmtDate(p.date);
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'link-btn danger';
    del.textContent = '删除';
    del.addEventListener('click', function () { removePhoto(p); });
    meta.appendChild(dateSpan);
    meta.appendChild(del);

    body.appendChild(cap);
    body.appendChild(meta);
    card.appendChild(thumb);
    card.appendChild(body);
    return card;
  }

  async function saveCaption(photo, caption) {
    if ((photo.caption || '') === caption) return;
    photo.caption = caption;

    if (!hasRepo()) {
      var list = localPhotos();
      list.forEach(function (p) { if (p.id === photo.id) p.caption = caption; });
      saveLocal(list);
      log('说明已保存（本机草稿）。', 'ok');
      return;
    }

    try {
      var existing = await readRemoteIndex();
      existing.forEach(function (p) { if (p.id === photo.id) p.caption = caption; });
      await commit([{ path: INDEX_PATH, base64: textToB64(JSON.stringify(existing, null, 2)) }], [], 'Update caption');
      state.photos = existing;
      log('说明已保存，约 30 秒后网站生效。', 'ok');
    } catch (err) {
      log('保存说明失败：' + err.message, 'err');
    }
  }

  async function removePhoto(photo) {
    if (!window.confirm('删除这张照片？此操作不可恢复。')) return;

    try {
      if (!hasRepo()) {
        var list = localPhotos().filter(function (p) { return p.id !== photo.id; });
        saveLocal(list);
        state.photos = list;
        renderList();
        log('已从本机草稿删除。', 'ok');
        return;
      }

      log('正在删除…');
      var existing = await readRemoteIndex();
      var rest = existing.filter(function (p) { return p.id !== photo.id; });
      var deletions = photo.file ? [PHOTO_DIR + '/' + photo.file] : [];
      await commit(
        [{ path: INDEX_PATH, base64: textToB64(JSON.stringify(rest, null, 2)) }],
        deletions,
        'Delete a photo'
      );
      state.photos = rest;
      renderList();
      log('已删除，约 30 秒后网站生效。', 'ok');
    } catch (err) {
      log('删除失败：' + err.message, 'err');
    }
  }

  /* ---------------- 列表刷新 ---------------- */
  async function refreshList() {
    var badge = $('mode-badge');
    if (hasRepo()) {
      try {
        state.photos = await readRemoteIndex();
        badge.textContent = '仓库模式 · ' + getCfg().owner + '/' + getCfg().repo;
        badge.classList.add('remote');
      } catch (err) {
        log('读取仓库索引失败：' + err.message, 'err');
        state.photos = localPhotos();
        badge.textContent = '连接异常 · 显示本机草稿';
        badge.classList.remove('remote');
      }
    } else {
      state.photos = localPhotos();
      badge.textContent = '本地草稿模式';
      badge.classList.remove('remote');
    }
    renderList();
  }

  /* ---------------- 进站 ---------------- */
  function enter() {
    $('gate').hidden = true;
    $('app').hidden = false;
    var c = getCfg();
    $('cfg-owner').value = c.owner || '';
    $('cfg-repo').value = c.repo || '';
    $('cfg-branch').value = c.branch || '';
    $('cfg-token').value = c.token || '';
    refreshList();
  }

  /* ---------------- 事件绑定 ---------------- */
  $('gate-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var pass = $('gate-pass').value;
    var msg = $('gate-msg');
    msg.className = 'msg';
    msg.textContent = '';

    if (pass.length < 4) { msg.textContent = '口令至少 4 位'; return; }

    try {
      var cfg = getCfg();
      var hash = await sha256(pass);

      if (!cfg.passHash) {
        cfg.passHash = hash;
        setCfg(cfg);
        sessionStorage.setItem(UNLOCK_KEY, '1');
        enter();
        return;
      }
      if (hash !== cfg.passHash) {
        msg.textContent = '口令不正确';
        $('gate-pass').select();
        return;
      }
      sessionStorage.setItem(UNLOCK_KEY, '1');
      enter();
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  $('btn-lock').addEventListener('click', function () {
    sessionStorage.removeItem(UNLOCK_KEY);
    window.location.reload();
  });

  var dz = $('dropzone');
  var fi = $('file-input');

  dz.addEventListener('click', function () { fi.click(); });
  dz.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); }
  });
  fi.addEventListener('change', function () {
    if (fi.files && fi.files.length) uploadFiles(fi.files);
    fi.value = '';
  });
  ['dragenter', 'dragover'].forEach(function (type) {
    dz.addEventListener(type, function (e) { e.preventDefault(); dz.classList.add('is-over'); });
  });
  ['dragleave', 'drop'].forEach(function (type) {
    dz.addEventListener(type, function (e) { e.preventDefault(); dz.classList.remove('is-over'); });
  });
  dz.addEventListener('drop', function (e) {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      uploadFiles(e.dataTransfer.files);
    }
  });

  $('btn-save').addEventListener('click', async function () {
    var cfg = getCfg();
    cfg.owner = $('cfg-owner').value.trim();
    cfg.repo = $('cfg-repo').value.trim();
    cfg.branch = $('cfg-branch').value.trim();
    cfg.token = $('cfg-token').value.trim();
    setCfg(cfg);

    var msg = $('cfg-msg');
    msg.className = 'msg';

    if (!hasRepo()) {
      msg.textContent = '用户名、仓库名、Token 都要填写；留空则继续用本机草稿模式。';
      return;
    }

    msg.textContent = '正在测试连接…';
    try {
      var repo = await gh('');
      var pushable = repo.permissions && repo.permissions.push;
      msg.textContent = '已连接 ' + repo.full_name + ' · ' +
        (pushable ? '有写入权限' : '当前 Token 没有写入权限，请确认 Contents 权限为 Read and write');
      msg.className = pushable ? 'msg ok' : 'msg';
      await refreshList();
    } catch (err) {
      msg.textContent = '连接失败：' + err.message;
    }
  });

  $('btn-clear').addEventListener('click', function () {
    if (!window.confirm('清除本机保存的用户名、Token 与口令？照片本身不会受影响。')) return;
    var cfg = getCfg();
    var passHash = cfg.passHash;
    setCfg(passHash ? { passHash: passHash } : {});
    sessionStorage.removeItem(UNLOCK_KEY);
    window.location.reload();
  });

  /* ---------------- 初始化 ---------------- */
  (function init() {
    var cfg = getCfg();
    if (!cfg.passHash) {
      $('gate-sub').textContent = '首次使用：先设置一个管理口令（仅保存在本机，用于进入后台）。';
      $('gate-label').textContent = '设置口令';
      $('gate-submit').textContent = '设置并进入';
      return;
    }
    if (sessionStorage.getItem(UNLOCK_KEY) === '1') { enter(); return; }
    $('gate-sub').textContent = '请输入管理口令';
  })();
})();
