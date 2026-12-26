(function () {
  'use strict';

  var gallery = document.getElementById('gallery');
  var emptyEl = document.getElementById('empty');
  var lb = document.getElementById('lightbox');
  var lbImg = document.getElementById('lb-img');
  var lbCap = document.getElementById('lb-cap');
  var lbCounter = document.getElementById('lb-counter');
  var yearEl = document.getElementById('year');

  var photos = [];
  var current = -1;

  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  function normalize(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i] || {};
      if (!p.file && !p.src) continue;
      out.push({
        src: p.src || ('photos/' + p.file),
        caption: typeof p.caption === 'string' ? p.caption : '',
        w: Number(p.w) || 0,
        h: Number(p.h) || 0
      });
    }
    return out;
  }

  function readLocalDraft() {
    try {
      return normalize(JSON.parse(localStorage.getItem('liugy_local_photos') || '[]'));
    } catch (e) {
      return [];
    }
  }

  async function load() {
    try {
      var res = await fetch('data/photos.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('index missing');
      var data = await res.json();
      var list = normalize(data);
      if (!list.length) {
        var draft = readLocalDraft();
        if (draft.length) return draft;
      }
      return list;
    } catch (err) {
      return readLocalDraft();
    }
  }

  function render() {
    gallery.innerHTML = '';
    if (!photos.length) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    var frag = document.createDocumentFragment();
    photos.forEach(function (p, i) {
      var fig = document.createElement('figure');
      fig.className = 'tile';
      fig.tabIndex = 0;
      fig.dataset.i = String(i);
      fig.setAttribute('role', 'button');
      fig.setAttribute('aria-label', p.caption || ('查看第 ' + (i + 1) + ' 张照片'));

      var img = document.createElement('img');
      img.src = p.src;
      img.alt = p.caption || ('照片 ' + (i + 1));
      img.loading = 'lazy';
      img.decoding = 'async';
      if (p.w) img.width = p.w;
      if (p.h) img.height = p.h;

      if (img.complete && img.naturalWidth) {
        img.classList.add('is-loaded');
      } else {
        img.addEventListener('load', function () { img.classList.add('is-loaded'); }, { once: true });
      }

      fig.appendChild(img);

      if (p.caption) {
        var cap = document.createElement('figcaption');
        cap.textContent = p.caption;
        fig.appendChild(cap);
      }

      frag.appendChild(fig);
    });

    gallery.appendChild(frag);
  }

  function preload(i) {
    var p = photos[(i + photos.length) % photos.length];
    if (p) {
      var img = new Image();
      img.src = p.src;
    }
  }

  function paint() {
    var p = photos[current];
    if (!p) return;
    lbImg.src = p.src;
    lbImg.alt = p.caption || ('照片 ' + (current + 1));
    lbCap.textContent = p.caption || '';
    lbCounter.textContent = (current + 1) + ' / ' + photos.length;
    preload(current + 1);
    preload(current - 1);
  }

  function openAt(i) {
    if (!photos.length) return;
    current = (i + photos.length) % photos.length;
    paint();
    lb.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function close() {
    lb.classList.remove('open');
    document.body.style.overflow = '';
    current = -1;
  }

  function step(delta) {
    if (current < 0) return;
    current = (current + delta + photos.length) % photos.length;
    paint();
  }

  gallery.addEventListener('click', function (e) {
    var tile = e.target.closest('.tile');
    if (tile) openAt(Number(tile.dataset.i));
  });

  gallery.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var tile = e.target.closest('.tile');
    if (!tile) return;
    e.preventDefault();
    openAt(Number(tile.dataset.i));
  });

  document.getElementById('lb-close').addEventListener('click', close);
  document.getElementById('lb-prev').addEventListener('click', function () { step(-1); });
  document.getElementById('lb-next').addEventListener('click', function () { step(1); });

  lb.addEventListener('click', function (e) {
    if (e.target === lb) close();
  });

  document.addEventListener('keydown', function (e) {
    if (!lb.classList.contains('open')) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'ArrowLeft') step(-1);
  });

  var touchX = null;
  lb.addEventListener('touchstart', function (e) {
    if (e.touches.length === 1) touchX = e.touches[0].clientX;
  }, { passive: true });

  lb.addEventListener('touchend', function (e) {
    if (touchX === null) return;
    var dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 45) step(dx < 0 ? 1 : -1);
  }, { passive: true });

  load().then(function (list) {
    photos = list;
    render();
  });
})();
