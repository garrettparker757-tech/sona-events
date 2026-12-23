/* Guest order page. Two steps: choose photos, then give a name and send. */
(function () {
  'use strict';
  var C = window.SonaCommon, CFG = window.SONA;
  var $ = function (id) { return document.getElementById(id); };
  var parts = location.pathname.split('/').filter(Boolean);
  /* guests: /e/<event>; staff ordering for themselves: /admin/order/<event>, which the home screen app keeps inside the app */
  var STAFF_PATH = parts[0] === 'admin' && parts[1] === 'order' && !!parts[2];
  var slug = (parts[0] === 'e' && parts[1]) ? decodeURIComponent(parts[1]) : STAFF_PATH ? decodeURIComponent(parts[2]) : (new URLSearchParams(location.search).get('e') || '');
  slug = slug.toLowerCase();
  /* Staff mode (/e/<event>?staff=1): a signed-in staff member makes an order themselves.
     Same photo tools, but no prices or payment, any event status, and it goes straight to the print queue. */
  var STAFF = STAFF_PATH || new URLSearchParams(location.search).get('staff') === '1';
  /* Staff adding photos to an order they already made (/admin/order/<event>?add=<order>). Photos picked for it are kept
     apart from any other order being put together on this device, so one customer's photos never land on another's order. */
  var STAFF_ADD = STAFF && /^[0-9a-f-]{36}$/i.test(new URLSearchParams(location.search).get('add') || '') ? new URLSearchParams(location.search).get('add').toLowerCase() : null;
  var DKEY = STAFF_ADD ? 'staff-add|' + STAFF_ADD : (STAFF ? 'staff|' : '') + slug;   /* staff and guest drafts on one device stay apart */

  var state = { event: null, items: [], editing: null, nextId: 1, orderId: null, sending: false, busy: false, overlay: null, addTo: null };
  /* Private events can hide prices: the host pays, not the guest. */
  function priceOf(n) { return state.event && (state.event.show_prices === false || state.event.free) ? null : C.priceFor(n); }
  function isFree() { return !!(state.event && state.event.free && !STAFF); }
  var sb = null;
  var VIEWS = ['view-loading', 'view-closed', 'view-booth', 'view-photos', 'view-name', 'view-check', 'view-done'];

  function show(view, focusId) {
    if (view === 'view-done') { try { boothDone(); } catch (err) {} }
    VIEWS.forEach(function (id) { $(id).hidden = id !== view; });
    $('help-line').hidden = view === 'view-loading';
    window.scrollTo(0, 0);
    if (focusId) { try { $(focusId).focus({ preventScroll: true }); } catch (err) {} }
  }
  function closed(title, msg) {
    $('closed-title').textContent = title;
    $('closed-msg').textContent = msg;
    show('view-closed');
  }
  function total() { return state.items.reduce(function (n, it) { return n + it.qty; }, 0); }
  /* adding photos to an order already sent: the magnets already in it count toward the price and the limit */
  function have() { return state.addTo ? state.addTo.have : 0; }
  function inOrder() { return have() + total(); }
  function remaining() { return state.event.max_magnets - inOrder(); }
  /* photo booth, one photo per guest: a copy for everyone in the photo, up to this many (the server allows the same) */
  var GROUP_MAX = 10;
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ---------- reminder of the last order placed on this phone ---------- */
  function storeKey() { return 'sona-last-order-' + slug; }
  function showLastOrder() {
    try {
      var saved = JSON.parse(localStorage.getItem(storeKey()) || 'null');
      if (!saved || Date.now() - saved.at > 12 * 3600 * 1000 || state.addTo) { $('last-order').hidden = true; return; }
      /* photo booth: no order numbers and no names at pickup, so no banner about the last order either */
      if (isBooth()) { $('last-order').hidden = true; return; }
      $('last-no').textContent = 'Your order number is ' + saved.no + '.';
      $('last-text').textContent = (state.event && state.event.kind === 'private'
        ? 'Pick your magnets up at the Sona Magnets table before the end of the event, under the name '
        : 'Magnets take 10-15 minutes. Pick them up at the table under the name ') + saved.name + '. You can order more below.';
      $('last-order').hidden = false;
      $('last-pay').hidden = true;
      if (saved.id) track(saved.id, true);
      if (saved.payId) {
        sb.rpc('order_payment', { p_order_id: saved.payId }).then(function (r) {
          var p = r.data && r.data[0];
          if (p && !p.paid && (p.pay_status === 'pending' || p.pay_status === 'failed')) $('last-text').textContent = 'We start your magnets as soon as you have paid. Pay on your phone, or at the Sona Magnets table under the name ' + saved.name + '.';
          if (p && !p.paid && p.pay_status === 'pending' && p.pay_url) { $('last-pay').href = p.pay_url; $('last-pay').hidden = false; }
          /* photos were added but the new payment page was never made (page closed): make it now */
          if (p && !p.paid && p.pay_status === 'pending' && !p.pay_url) {
            squareCall('create', saved.payId).then(function (d) { if (d && d.url) { $('last-pay').href = d.url; $('last-pay').hidden = false; } }, function () {});
          }
        }, function () {});
      }
    } catch (err) {}
  }
  /* coming back with the browser's Back button from Square: start fresh so the page is not stuck */
  window.addEventListener('pageshow', function (e) { if (e.persisted) location.reload(); });
  function payOnline() { return !!(state.event && state.event.pay_online && state.event.show_prices !== false && !state.event.free); }
  /* asks our server to make a Square checkout page for the order (or check whether it is paid) */
  async function squareCall(action, orderId, tip) {
    var body = { action: action, order_id: orderId };
    if (tip) body.tip = tip;
    var r = await sb.functions.invoke('square', { body: body });
    if (r.error) throw r.error;
    return r.data || {};
  }
  function doneText(count, paid, justReady) {
    var ready = state.event.kind === 'private'
      ? 'They will be ready a little later, so please pick them up at the Sona Magnets table before the end of the event. Just tell us your name or order number.'
      : 'They will be ready in 10-15 minutes, so feel free to shop around. Then come back to the table and tell us your name or order number.';
    /* photo booth: guests pick up from the table on their own, so nothing about names or numbers */
    if (isBooth()) {
      var it = count === 1 ? 'it' : 'them';
      ready = state.event.kind === 'private'
        ? (count === 1 ? 'It' : 'They') + ' will be ready a little later. Pick ' + it + ' up at the Sona Magnets table before the end of the event.'
        : (count === 1 ? 'It' : 'They') + ' will be ready in 10-15 minutes, so feel free to look around. Then pick ' + it + ' up at the Sona Magnets table.';
      return (justReady ? '' : count === 1 ? 'We are making your magnet. ' : count ? 'We are making ' + plural(count, 'magnet') + ' for you. ' : 'We are making your magnets. ') + ready;
    }
    return (justReady ? '' : count ? 'We are making ' + plural(count, 'magnet') + ' for you. ' : 'We are making your magnets. ') + ready;
  }
  /* Back from Square: say whether the payment went through. */
  async function returnFromSquare(orderId) {
    try { history.replaceState(null, '', location.pathname); } catch (err) {}
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(storeKey()) || 'null'); } catch (err) {}
    $('done-no').textContent = saved && saved.payId === orderId ? saved.no : '';
    $('done-hello').textContent = 'Checking your payment.';
    $('done-totalbox').hidden = true; $('pay-again').hidden = true; $('done-text').textContent = '';
    show('view-done');
    state.fromSquare = true; $('pay-phone-box').hidden = true;
    var name = saved && saved.name ? ', ' + saved.name : '';
    function paid(st) {
      $('done-hello').textContent = 'Paid. Thank you' + name + '!';
      $('done-text').textContent = doneText(saved && saved.count, true) + (st && st.tip > 0 ? ' And thank you so much for the tip!' : '');
      $('pay-again').hidden = true;
      track(orderId);
    }
    async function ask() {
      var st = {};
      try { st = await squareCall('status', orderId); } catch (err) { st = {}; }
      if (st.order_no) $('done-no').textContent = st.order_no;
      return st;
    }
    /* Square usually confirms within a few seconds; give it up to about 20 */
    var st = {};
    for (var i = 0; i < 8; i++) {
      st = await ask();
      if (st.paid) { paid(st); return; }
      await wait(2500);
    }
    $('done-hello').textContent = 'We have not received your payment yet';
    $('done-text').textContent = 'Your photos are saved with us, and we start your magnets as soon as you have paid. If you already paid, it can take a minute to show up: keep this page open, or show it at the Sona Magnets table.';
    if (st.url) { $('pay-link').href = st.url; $('pay-again').hidden = false; }
    track(orderId);
    /* keep checking quietly for a few minutes and switch to "Paid" when it arrives */
    for (var j = 0; j < 36; j++) {
      await wait(5000);
      if (document.hidden) continue;
      st = await ask();
      if (st.paid) { paid(st); return; }
    }
  }

  /* ---------- live order status: in the queue, printing, ready ----------
     The guest's page asks every few seconds while it is open. Staff tap Ready on their side. */
  var tracking = { id: null, timer: null, wasReady: false, since: 0, compact: false };
  function progressText(p) {
    if (p.status === 'done') return { step: 3, line: 'Picked up. Enjoy your magnets!', sub: '' };
    if (p.ready && oneMagnet()) return { step: 3, line: 'Your magnet is ready!', sub: 'Pick it up at the Sona Magnets table.' };
    if (p.ready) return { step: 3, line: 'Your magnets are ready!', sub: isBooth() ? 'Pick them up at the Sona Magnets table.' : 'Come to the Sona Magnets table and give us your name or order number ' + p.order_no + '.' };
    if (!p.paid && !p.printed && (p.pay_status === 'pending' || p.pay_status === 'failed'))
      return { step: 1, line: 'Waiting for your payment', sub: 'Pay on your phone or at the Sona Magnets table. Your magnets start once you have paid.' };
    if (p.printed && oneMagnet()) return { step: 2, line: 'Your magnet is being made', sub: 'We print, cut and press each one. This page shows Ready when it is done.' };
    if (p.printed) return { step: 2, line: 'Your magnets are being made', sub: 'We print, cut and press each one. This page shows Ready when they are done.' };
    var ahead = p.ahead_orders || 0;
    return { step: 1, line: ahead ? (ahead === 1 ? '1 order ahead of yours' : ahead + ' orders ahead of yours') : 'You are next in line',
      sub: oneMagnet() ? 'Keep this page open. It changes to Ready when your magnet is done.' : 'Keep this page open. It changes to Ready when your magnets are done.' };
  }
  function canAdd(p) { return !!p && p.status === 'new' && !p.printed && !p.paid && !p.ready && p.pay_status !== 'paid' && roomToAdd(); }
  /* no "add more" when the order already has as many magnets as the event allows, or orders are closed */
  function roomToAdd() {
    var ev = state.event; if (!ev) return true;
    if (ev.status && ev.status !== 'live') return false;
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(storeKey()) || 'null'); } catch (err) {}
    if (!saved || saved.id !== tracking.id || !saved.count) return true;
    return saved.count < ev.max_magnets;
  }
  function showProgress(p, compact) {
    var t = progressText(p), ready = p.ready && p.status !== 'done', addable = canAdd(p) && !STAFF && !isBooth();
    if (compact) $('last-add').hidden = !addable;
    else { $('add-more').hidden = !addable; $('again').textContent = addable ? 'Start a separate order' : 'Order more magnets'; }
    if (compact) {
      $('last-status').hidden = false;
      $('last-status').textContent = t.line;
      $('last-status').className = 'track-line small' + (ready ? ' ready' : '');
    } else {
      $('track').hidden = false;
      $('track').className = 'track' + (ready ? ' is-ready' : '');
      [1, 2, 3].forEach(function (i) { $('tr-' + i).className = i < t.step ? 'on' : i === t.step ? 'now' : ''; });
      $('track-line').textContent = t.line;
      $('track-sub').textContent = t.sub;
    }
    if (ready && !tracking.wasReady) {
      tracking.wasReady = true;
      document.title = 'Ready! | Sona Magnets';
      try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (err) {}
    }
  }
  function track(orderId, compact) {
    clearTimeout(tracking.timer);
    /* photo booth with nothing to pay: the last page stays simple, with no waiting or ready steps */
    if (isBooth() && !payOnline()) { tracking = { id: null }; $('track').hidden = true; return; }
    var wasReady = tracking.id === orderId && tracking.wasReady;
    tracking = { id: orderId, timer: null, wasReady: wasReady, since: Date.now(), compact: !!compact };
    var mine = tracking;
    async function tick() {
      if (tracking !== mine) return;
      if (!document.hidden) {
        var r = null;
        try { r = await sb.rpc('order_progress', { p_order_id: orderId }); } catch (err) { r = null; }
        if (tracking !== mine) return;
        var p = r && r.data && r.data[0];
        if (p) {
          showProgress(p, mine.compact);
          if (p.status === 'done') return;   /* picked up: nothing more to watch */
        }
      }
      /* every 6 seconds for the first hour, then every 30 seconds, for up to 8 hours */
      var age = Date.now() - mine.since;
      if (age > 8 * 3600 * 1000) return;
      mine.timer = setTimeout(tick, age < 3600 * 1000 ? 6000 : 30000);
    }
    tick();
  }
  /* coming back to the page: check straight away */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && tracking.id) track(tracking.id, tracking.compact);
  });

  /* ---------- an unfinished order is kept on this device ----------
     Photos and every adjustment are written to the browser's own storage as you go, so a closed tab,
     a locked phone or a dead battery does not lose the work. It is cleared once the order is sent. */
  var draft = { db: null, timer: null, ok: false, failed: false, restored: 0, KEEP_MS: 48 * 3600 * 1000 };
  function draftOpen() {
    return new Promise(function (resolve) {
      try {
        if (!window.indexedDB) return resolve(null);
        var req = indexedDB.open('sona-drafts', 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos');
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { resolve(null); };
        req.onblocked = function () { resolve(null); };
      } catch (err) { resolve(null); }
    });
  }
  function draftTx(store, mode, work) {
    return new Promise(function (resolve) {
      if (!draft.db) return resolve(null);
      try {
        var tx = draft.db.transaction(store, mode), out = work(tx.objectStore(store));
        tx.oncomplete = function () { resolve({ value: out ? out.result : undefined }); };
        tx.onerror = tx.onabort = function () { resolve(null); };
      } catch (err) { resolve(null); }
    });
  }
  function photoKey(id) { return DKEY + '|' + id; }
  function draftPutPhoto(it) { return draftTx('photos', 'readwrite', function (s) { return s.put(it.blob, photoKey(it.id)); }); }
  function draftDropPhoto(id) { return draftTx('photos', 'readwrite', function (s) { return s.delete(photoKey(id)); }); }
  function draftMeta() {
    return {
      at: Date.now(), nextId: state.nextId, orderId: state.orderId, addTo: state.addTo,
      name: $('guest-name').value, contact: $('guest-contact').value, note: $('guest-note').value,
      items: state.items.filter(function (it) { return it.stored; }).map(function (it) {
        return { id: it.id, iw: it.iw, ih: it.ih, small: it.small, fit: !!it.fit, zoom: it.zoom, cx: it.cx, cy: it.cy, fz: it.fz, fx: it.fx, fy: it.fy, os: it.os == null ? null : it.os, ox: it.ox == null ? null : it.ox, oy: it.oy == null ? null : it.oy, ovOff: !!it.ovOff, qty: it.qty, uploaded: it.uploaded };
      })
    };
  }
  async function draftWrite() {
    clearTimeout(draft.timer); draft.timer = null;
    if (!draft.db || !state.event) return;
    var meta = draftMeta();
    var done = meta.items.length
      ? await draftTx('meta', 'readwrite', function (s) { return s.put(meta, DKEY); })
      : await draftTx('meta', 'readwrite', function (s) { return s.delete(DKEY); });
    draft.ok = !!done && meta.items.length === state.items.length;
    draft.failed = !draft.ok && state.items.length > 0;
    draftNote();
  }
  /* called after anything changes; writes a moment later so dragging does not write on every movement */
  function saveDraft() {
    if (!draft.db) return;
    clearTimeout(draft.timer);
    draft.timer = setTimeout(draftWrite, 350);
  }
  function draftNote() {
    var has = state.items.length > 0, n = $('draft-msg');
    n.hidden = !(has && draft.db);
    $('draft-clear').hidden = !(has && draft.restored);
    if (!has || !draft.db) return;
    n.className = 'note' + (draft.ok ? ' good' : draft.failed ? ' bad' : '');
    n.textContent = draft.ok
      ? (draft.restored ? 'Welcome back. Your ' + plural(draft.restored, 'photo') + ' and adjustments were kept. ' : '') + 'Your progress is saved on this device. If this page closes, open it again and it will all be here.'
      : draft.failed ? 'This device could not save your progress, so please finish and send this order without closing the page.'
      : 'Saving your progress on this device.';
  }
  async function draftClear() {
    clearTimeout(draft.timer); draft.timer = null; draft.restored = 0; draft.ok = false; draft.failed = false;
    if (!draft.db) return;
    await draftTx('meta', 'readwrite', function (s) { return s.delete(DKEY); });
    await draftTx('photos', 'readwrite', function (s) { return s.delete(IDBKeyRange.bound(DKEY + '|', DKEY + '|\uffff')); });
  }
  function draftImage(blob) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () { resolve(img.naturalWidth ? img : null); };
      img.onerror = function () { resolve(null); };
      try { img.src = URL.createObjectURL(blob); } catch (err) { resolve(null); }
    });
  }
  async function draftRestore() {
    draft.db = await draftOpen();
    if (!draft.db) return;
    var got = await draftTx('meta', 'readonly', function (s) { return s.get(DKEY); }), meta = got && got.value;
    if (!meta || !meta.items || !meta.items.length) return;
    if (Date.now() - meta.at > draft.KEEP_MS) { await draftClear(); return; }
    var room = state.event.max_magnets - (meta.addTo ? meta.addTo.have || 0 : 0);
    for (var i = 0; i < meta.items.length; i++) {
      var m = meta.items[i];
      var kept = await draftTx('photos', 'readonly', function (s) { return s.get(photoKey(m.id)); }), blob = kept && kept.value;
      if (!blob || room < 1) continue;
      var img = await draftImage(blob);
      if (!img) continue;
      img = await C.workCopy(img);
      var qty = Math.max(1, Math.min(m.qty || 1, room)); room -= qty;
      state.items.push({ id: m.id, img: img, iw: img.naturalWidth, ih: img.naturalHeight, small: !!m.small, blob: blob, stored: true,
        fit: !!m.fit, zoom: m.zoom || 1, cx: m.cx == null ? 0.5 : m.cx, cy: m.cy == null ? 0.5 : m.cy,
        fz: m.fz || 1, fx: m.fx == null ? 0.5 : m.fx, fy: m.fy == null ? 0.5 : m.fy, os: m.os == null ? null : m.os, ox: m.ox == null ? null : m.ox, oy: m.oy == null ? null : m.oy, ovOff: !!m.ovOff, qty: qty, rev: 0, uploaded: m.uploaded || null });
      C.normalize(state.items[state.items.length - 1]); C.normalizeFit(state.items[state.items.length - 1]);
    }
    if (!state.items.length) { await draftClear(); return; }
    state.nextId = Math.max(meta.nextId || 1, state.items.reduce(function (n, it) { return Math.max(n, it.id + 1); }, 1));
    state.orderId = meta.orderId || null;
    state.addTo = meta.addTo && meta.addTo.id === state.orderId ? meta.addTo : null;
    $('guest-name').value = meta.name || ''; $('guest-contact').value = meta.contact || '';
    if (meta.note) { $('guest-note').value = meta.note; $('note-wrap').hidden = false; $('note-open').hidden = true; }
    draft.restored = state.items.length; draft.ok = true;
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden && draft.timer) draftWrite(); });
  window.addEventListener('pagehide', function () { if (draft.timer) draftWrite(); });

  /* ---------- step 1: photos ---------- */
  /* Only a photo that is clearly not square loses anything to the square crop, so only those get the one-tap choice. */
  function notSquare(it) { return Math.max(it.iw, it.ih) / Math.min(it.iw, it.ih) >= 1.1; }
  function fitButton(it, idx, after) {
    var b = el('button', 'btn small', it.fit ? 'Fill the magnet' : 'Fit whole photo'); b.type = 'button';
    b.setAttribute('aria-label', (it.fit ? 'Fill the magnet with photo ' : 'Fit the whole of photo ') + (idx + 1));
    b.addEventListener('click', function () { it.fit = !it.fit; after(); });
    return b;
  }
  function renderPhotos() {
    var ul = $('photos'), left = remaining(), max = state.event.max_magnets, n = inOrder(), a = state.addTo;
    $('addto').hidden = !a;
    if (a) {
      $('addto-title').textContent = 'Adding to order ' + a.no + ' for ' + a.name;
      $('addto-text').textContent = STAFF ? 'It has ' + plural(a.have, 'magnet') + ' now.' + (a.printed ? ' The ones already printed stay printed. Only the new photos go to print.' : ' The new photos go on the same order.')
        : 'It already has ' + plural(a.have, 'magnet') + '. Choose more photos below. You pay one price for the whole order, so packs still save you money.';
    }
    ul.replaceChildren();
    state.items.forEach(function (it, idx) {
      var li = el('li', 'tile');
      var thumb = document.createElement('canvas');
      thumb.width = thumb.height = 240;
      thumb.setAttribute('role', 'img');
      thumb.setAttribute('aria-label', 'Photo ' + (idx + 1));
      C.drawFront(thumb.getContext('2d'), it, state.overlay, 240);
      thumb.addEventListener('click', function () { openEditor(it); });
      li.appendChild(thumb);

      var side = el('div', 'controls');
      var copies = el('div', 'copies');
      copies.appendChild(el('span', null, 'How many?'));
      var qty = el('span', 'qty');
      var minus = el('button', null, '−'); minus.type = 'button'; minus.setAttribute('aria-label', 'One fewer of photo ' + (idx + 1));
      var out;
      if (max > 12) {
        out = document.createElement('input'); out.type = 'number'; out.inputMode = 'numeric'; out.min = 1; out.max = Math.min(100, it.qty + left); out.value = it.qty;
        out.className = 'qtynum'; out.setAttribute('aria-label', 'How many of photo ' + (idx + 1));
        out.addEventListener('change', function () {
          var others = inOrder() - it.qty, v = Math.round(Number(out.value) || 1);
          it.qty = Math.min(Math.max(1, v), Math.max(1, state.event.max_magnets - others), 100);
          renderPhotos();
        });
      } else { out = el('output', null, String(it.qty)); }
      var plus = el('button', null, '+'); plus.type = 'button'; plus.setAttribute('aria-label', 'One more of photo ' + (idx + 1));
      minus.disabled = it.qty <= 1; plus.disabled = left <= 0 || it.qty >= 100;
      minus.addEventListener('click', function () { if (it.qty > 1) { it.qty--; renderPhotos(); } });
      plus.addEventListener('click', function () { if (remaining() > 0 && it.qty < 100) { it.qty++; renderPhotos(); } });
      qty.appendChild(minus); qty.appendChild(out); qty.appendChild(plus);
      copies.appendChild(qty);
      side.appendChild(copies);
      var row = el('div', 'row');
      var adjust = el('button', 'btn small', 'Adjust photo'); adjust.type = 'button';
      adjust.addEventListener('click', function () { openEditor(it); });
      row.appendChild(adjust);
      if (notSquare(it)) row.appendChild(fitButton(it, idx, renderPhotos));
      var remove = el('button', 'btn small', 'Remove'); remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove photo ' + (idx + 1));
      remove.addEventListener('click', function () { state.items = state.items.filter(function (x) { return x !== it; }); draftDropPhoto(it.id); note('photo-msg', ''); renderPhotos(); });
      row.appendChild(remove);
      side.appendChild(row);
      if (it.small) side.appendChild(el('p', 'tip', 'This photo is small, so it may print a little blurry.'));
      li.appendChild(side);
      ul.appendChild(li);
    });

    $('photo-help').textContent = state.items.length
      ? 'Each photo becomes one square magnet. Happy with them? Tap Next.'
      : a ? 'Each photo becomes one square magnet. You can add up to ' + Math.max(0, left) + ' more. Tap the yellow button to pick photos from your phone.'
      : 'Each photo becomes one square magnet. You can choose up to ' + max + '. Tap the yellow button to pick photos from your phone.';
    var cost = priceOf(n);
    $('counter').textContent = a ? plural(n, 'magnet') + ' in your order' : plural(n, 'magnet');
    $('tally-price').textContent = cost != null ? C.money(cost) : '';
    $('price-list').textContent = isFree() ? '' : state.event.show_prices === false ? '' : C.packs(max).map(function (t) { return t.qty + ' for ' + C.money(t.price); }).join('  \u00b7  ');
    var priced = state.event.show_prices !== false;
    var hint = priced ? packHint(n, max) : '', more = hint || !priced ? null : C.oneMore(n, max);
    if (more) hint = 'Add 1 more magnet for only ' + C.money(more.extra) + ' more. ' + more.qty + ' magnets are ' + C.money(more.price) + '.';
    $('deal').hidden = !hint;
    $('deal').textContent = hint; $('deal').className = 'deal';
    var add = $('add-label');
    add.textContent = state.items.length ? 'Add another photo' : a ? 'Choose photos to add' : 'Choose photos';
    add.className = 'btn wide ' + (state.items.length ? '' : 'primary big');
    add.classList.toggle('disabled', left <= 0);
    $('file-input').disabled = left <= 0;
    if (left <= 0 && state.items.length) add.textContent = 'That is the most for one order';
    /* photo booth: more photos come from the camera here, never from the phone's library */
    var cam = isBooth();
    add.hidden = cam; $('booth-more').hidden = !cam;
    if (cam) {
      $('file-input').disabled = true;
      $('booth-more').disabled = left <= 0;
      $('booth-more').textContent = left <= 0 ? 'That is the most for one order' : state.items.length ? 'Add another photo' : 'Add a photo';
      $('photos-title').textContent = 'Your photos';
      $('photo-help').textContent = state.items.length ? 'Each photo becomes one square magnet. Happy with them? Tap Next.' : 'Each photo becomes one square magnet. You can take up to ' + max + '.';
    }
    $('photos-bar').hidden = !state.items.length;
    draftNote(); saveDraft();
  }
  /* Magnets are sold in packs. When the count is in between, say exactly what to do. */
  function listSizes(sizes) {
    return sizes.length < 2 ? sizes.join('') : sizes.slice(0, -1).join(', ') + ' or ' + sizes[sizes.length - 1];
  }
  function packHint(n, max) {
    if (!n || priceOf(n) != null) return '';
    var near = C.nearestPacks(n, max), ways = [];
    if (near.up) ways.push('add ' + (near.up - n) + ' more for a pack of ' + near.up + ' (' + C.money(C.priceFor(near.up)) + ')');
    if (near.down) ways.push('remove ' + (n - near.down) + ' for a pack of ' + near.down + ' (' + C.money(C.priceFor(near.down)) + ')');
    return 'Magnets come in packs of ' + listSizes(C.packSizes(max)) + '. You have ' + n + ', so ' + ways.join(', or ') + '. You can use the same photo more than once with the + button.';
  }
  function note(id, text, kind) { var n = $(id); n.textContent = text || ''; n.className = 'note' + (kind ? ' ' + kind : ''); }

  async function addPhoto(photo) {
    var added = { id: state.nextId++, img: photo.img, iw: photo.iw, ih: photo.ih, small: photo.small, blob: photo.blob, fit: false, zoom: 1, cx: 0.5, cy: 0.5, fz: 1, fx: 0.5, fy: 0.5, qty: 1, rev: 0, uploaded: null };
    state.items.push(added);
    added.stored = !!(await draftPutPhoto(added));
    return added;
  }
  async function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length || state.busy) return;
    state.busy = true;
    /* "Choose another" on the adjust screen: the photo it is open on gives way once a new one is really ready */
    var swap = state.swap && state.items.indexOf(state.swap) >= 0 ? state.swap : null; state.swap = null;
    if (swap) { note('ed-msg', 'Getting your photo ready.'); $('editor-done').disabled = true; }
    var room = remaining() + (swap ? swap.qty : 0), failed = 0, skipped = 0;
    var fresh = FIRST_LOOK && room > 0 ? { items: [], at: 0, expect: Math.min(files.length, room), loading: true } : null;
    for (var i = 0; i < files.length; i++) {
      if (room <= 0) { skipped++; continue; }
      note('photo-msg', 'Opening photo ' + (i + 1) + ' of ' + files.length + '. One moment.');
      var photo = await C.loadPhoto(files[i]);
      if (photo) {
        if (swap) { state.items = state.items.filter(function (x) { return x !== swap; }); draftDropPhoto(swap.id); swap = null; }
        var it = await addPhoto(photo);
        room--;
        renderPhotos();
        if (fresh) lookAdd(fresh, it);
      } else {
        failed++;
        if (fresh) { fresh.expect = fresh.items.length + Math.min(files.length - i - 1, room); if (look === fresh) lookUi(); }
      }
    }
    if (fresh) lookLoaded(fresh);
    if (swap) { $('editor-done').disabled = false; note('ed-msg', 'We could not open that photo. Please try a different one.', 'bad'); }
    var notes = [];
    if (failed) notes.push((failed === 1 ? 'One photo' : failed + ' photos') + ' could not be opened. Please try a different photo, or ask us at the table.');
    if (skipped) notes.push('One order holds ' + plural(state.event.max_magnets, 'magnet') + ', so ' + (skipped === 1 ? 'one photo was' : skipped + ' photos were') + ' left out.');
    note('photo-msg', notes.join(' '), notes.length ? 'bad' : '');
    state.busy = false;
    renderPhotos();
  }

  /* ---------- adjust one photo ---------- */
  var editor = C.attachEditor($('editor-canvas'), function () { return state.editing; }, function () { syncZoom(); syncOv(); saveDraft(); }, function () { return state.overlay; }, function () { return state.editTarget; });
  /* With an overlay, the guest picks what their finger moves: the photo, or the overlay on top of it. */
  state.editTarget = 'photo';
  /* Lock the overlay (event setting): every magnet gets the overlay exactly as staff placed it, so guests
     only move and zoom their photo. Staff ordering for a guest keeps the overlay tools. */
  function ovLocked() { return !!(state.overlay && state.event && state.event.overlay_locked && !STAFF); }
  function unlockedBits(it) { if (it && ovLocked()) { it.os = null; it.ox = null; it.oy = null; it.ovOff = false; } }
  function setTarget(t) {
    state.editTarget = t === 'overlay' && state.overlay && !ovLocked() ? 'overlay' : 'photo';
    syncMode(); syncOv();
  }
  function syncOv() {
    if (ovLocked()) {
      unlockedBits(state.editing); state.editTarget = 'photo';
      $('move-seg').hidden = true; $('eov-off').hidden = true; $('eov-tools').hidden = true;
      $('editor-canvas').setAttribute('aria-label', 'Your photo with the event frame. Drag to move your photo.');
      return;
    }
    var it = state.editing, on = !!state.overlay, off = !!(it && it.ovOff), ovMode = on && !off && state.editTarget === 'overlay';
    $('move-seg').hidden = !on || off;
    $('eov-off').hidden = !on;
    $('eov-off').textContent = off ? 'Add the overlay back' : 'Remove the overlay from this photo';
    $('eov-off').className = 'btn small' + (off ? ' primary' : '');
    $('move-photo').setAttribute('aria-pressed', String(!ovMode));
    $('move-ov').setAttribute('aria-pressed', String(ovMode));
    $('eov-tools').hidden = !ovMode;
    $('editor-canvas').setAttribute('aria-label', ovMode ? 'Your photo with the overlay. Drag to move the overlay.' : 'Your photo. Drag to move it.');
    if (!it || !on) return;
    var s = it.os != null && isFinite(it.os) ? it.os : state.overlay.scale;
    $('eov-size').value = s;
    $('eov-smaller').disabled = s <= 0.101; $('eov-bigger').disabled = s >= 1.999;
    $('eov-reset').disabled = it.os == null;
  }
  function resizeOv(s) {
    var it = state.editing; if (!it || !state.overlay) return;
    C.ownOverlay(it, state.overlay);
    it.os = C.clamp(s, 0.1, 2);
    editor.draw(); syncOv(); saveDraft();
  }
  /* not everyone wants the overlay: it can come off a photo completely, and go back on */
  $('eov-off').addEventListener('click', function () {
    var it = state.editing; if (!it) return;
    it.ovOff = !it.ovOff;
    if (it.ovOff) state.editTarget = 'photo';
    editor.draw(); syncMode(); syncOv(); saveDraft();
  });
  $('move-photo').addEventListener('click', function () { setTarget('photo'); });
  $('move-ov').addEventListener('click', function () { setTarget('overlay'); });
  $('eov-size').addEventListener('input', function () { resizeOv(parseFloat(this.value) || 1); });
  $('eov-bigger').addEventListener('click', function () { var it = state.editing; if (it) resizeOv((it.os != null ? it.os : state.overlay.scale) * 1.15); });
  $('eov-smaller').addEventListener('click', function () { var it = state.editing; if (it) resizeOv((it.os != null ? it.os : state.overlay.scale) / 1.15); });
  $('eov-reset').addEventListener('click', function () {
    var it = state.editing; if (!it) return;
    it.os = null; it.ox = null; it.oy = null;
    editor.draw(); syncOv(); saveDraft();
  });
  /* Fill crops the photo to the square. Fit keeps the whole photo and puts white around it. */
  function syncMode() {
    var it = state.editing; if (!it) return;
    $('mode-fill').setAttribute('aria-pressed', String(!it.fit));
    $('mode-fit').setAttribute('aria-pressed', String(!!it.fit));
    /* a fitted photo zooms too, as far as the point where its white bars are gone */
    $('zoom-tools').hidden = state.editTarget === 'overlay' || (!!it.fit && C.fitMax(it) < 1.03);
    $('zoom').max = C.zoomMax(it);
    syncHelp();
  }
  function syncHelp() {
    var it = state.editing; if (!it) return;
    $('ed-help').textContent = state.editTarget === 'overlay' && state.overlay && !it.ovOff ? 'Drag the overlay to put it where you like. Use the slider, or pinch, to make it bigger or smaller.'
      : !it.fit ? 'Drag the photo with your finger to move it.'
      : C.getZoom(it) <= 1.005 ? 'Your whole photo is on the magnet with white filling the rest. Nothing is cut off. Zoom in a little to shrink the white.'
      : 'Zoomed in: the white is smaller and a little is trimmed off the ends. Drag to choose which part shows.';
  }
  function setMode(fit) {
    var it = state.editing; if (!it) return;
    it.fit = fit; editor.draw(); syncMode(); syncZoom(); saveDraft();
  }
  $('mode-fill').addEventListener('click', function () { setMode(false); });
  $('mode-fit').addEventListener('click', function () { setMode(true); });
  function syncZoom() {
    var it = state.editing; if (!it) return;
    var z = C.getZoom(it), max = C.zoomMax(it);
    $('zoom-out').disabled = z <= 1.001;
    $('zoom-in').disabled = z >= max - 0.001;
    $('zoom').max = max; $('zoom').value = z;
    syncHelp();
  }
  /* dir is +1 or -1. A fitted photo has a short zoom range, so it moves in quarters of that range. */
  function zoomBy(dir) {
    var it = state.editing; if (!it) return;
    var step = it.fit ? Math.max(0.02, (C.zoomMax(it) - 1) / 4) : 0.25;
    C.setZoom(it, Math.round((C.getZoom(it) + dir * step) * 100) / 100);
    editor.draw(); syncZoom(); saveDraft();
  }
  /* what the photo looked like when the editor opened, so Go back can put it back exactly */
  var EDIT_KEYS = ['zoom', 'cx', 'cy', 'fit', 'fz', 'fx', 'fy', 'os', 'ox', 'oy', 'ovOff'];
  /* ---------- the first look: straight from choosing photos to adjusting them ----------
     The adjust screen opens by itself on the first photo, while the others are still loading, and Looks good
     moves on to the next one. "Use the rest as they are" leaves early. Staff adding photos themselves skip this. */
  var FIRST_LOOK = !STAFF;
  var look = null;   /* { items, at, expect: how many in all, loading, waiting: for the next to load, booth } */
  function lookAdd(l, it) {
    l.items.push(it);
    if (l.items.length === 1) { look = l; openEditor(it); }
    else if (look === l && l.waiting) { l.waiting = false; l.at++; openEditor(l.items[l.at]); }
    else if (look === l) lookUi();
  }
  function lookLoaded(l) {
    l.loading = false; l.expect = l.items.length;
    if (look !== l) return;
    if (l.waiting) lookEnd(); else lookUi();
  }
  function lookNext() {
    var l = look;
    if (l.at + 1 < l.items.length) { l.at++; openEditor(l.items[l.at]); }
    else if (l.loading && l.expect > l.items.length) { l.waiting = true; lookUi(); }
    else lookEnd();
  }
  function lookEnd() {
    var wasBooth = look && look.booth;
    look = null; closeEditor();
    if (wasBooth && boothSingle()) goName(); else show('view-photos', 'photos-title');
  }
  function lookUi() {
    var l = look, it = state.editing, more = !!l && l.at + 1 < l.expect;
    $('editor-back').hidden = !!l;
    $('ed-skip').hidden = !more; $('ed-other').hidden = !l || l.expect > 1;
    $('ed-start').hidden = !(l && l.booth);
    $('editor-done').disabled = !!(l && l.waiting) || booth.loading;
    $('editor-done').textContent = !l ? 'Looks good' : l.waiting ? 'Opening the next photo' : more ? 'Looks good, next photo' : l.booth && boothSingle() ? 'Love it! Use this photo' : 'Looks good';
    $('ed-title').textContent = !l ? 'Adjust your photo' : l.expect > 1 ? 'Photo ' + (l.at + 1) + ' of ' + l.expect : 'This is your magnet';
    $('ed-again').textContent = it && it.snapped ? 'Retake' : 'Choose another';
    note('ed-msg', l && it && it.small ? 'This photo is small, so it may print a little blurry.' : '');
  }
  $('ed-skip').addEventListener('click', lookEnd);
  $('ed-again').addEventListener('click', function () {
    /* the phone's camera or photos; what is on screen stays if they back out */
    if (look && look.booth) { $('booth-retake').click(); return; }
    state.swap = state.editing;
    $('file-input').disabled = false; $('file-input').click();
  });
  $('ed-start').addEventListener('click', function () { look = null; state.editing = null; $('editor').hidden = true; $('booth-exit').click(); });
  function openEditor(it) {
    state.editBefore = {};
    EDIT_KEYS.forEach(function (k) { state.editBefore[k] = it[k]; });
    state.editing = it; state.editTarget = 'photo';
    $('editor').hidden = false; $('editor').scrollTop = 0;
    editor.draw(); syncMode(); syncZoom(); syncOv(); lookUi();
    try { $('editor-done').focus({ preventScroll: true }); } catch (err) {}
  }
  function closeEditor() {
    state.editing = null; state.swap = null; $('editor').hidden = true; renderPhotos(); boothDraw();
    if (state.returnToCheck) { state.returnToCheck = false; goCheck(); }
  }
  $('zoom').addEventListener('input', function () {
    var it = state.editing; if (!it) return;
    C.setZoom(it, parseFloat(this.value) || 1);
    editor.draw(); saveDraft();
    var z = C.getZoom(it);
    $('zoom-out').disabled = z <= 1.001; $('zoom-in').disabled = z >= C.zoomMax(it) - 0.001;
    syncHelp();
  });
  $('zoom-in').addEventListener('click', function () { zoomBy(1); });
  $('zoom-out').addEventListener('click', function () { zoomBy(-1); });
  $('editor-done').addEventListener('click', function () { if (look) lookNext(); else closeEditor(); });
  $('editor-back').addEventListener('click', function () {
    var it = state.editing, before = state.editBefore;
    if (it && before) { EDIT_KEYS.forEach(function (k) { it[k] = before[k]; }); it.rev = (it.rev || 0) + 1; saveDraft(); }
    closeEditor();
  });
  /* a stray tap beside the card does not skip the first look */
  $('editor').addEventListener('click', function (e) { if (e.target === this && !look) closeEditor(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.editing) { look = null; closeEditor(); } });

  /* ---------- photo booth: one photo per guest, taken or picked on the phone ----------
     The first screen asks which: "Take a photo now" opens the phone's own camera (back camera first, full
     photo quality, focus, flash and zoom), and "Choose from my phone" opens their photos. Either way they then
     see the front of their magnet with the frame on it, and can retake, choose another, adjust it, start over,
     or use it. */
  var booth = { shot: null, loading: false };
  function isBooth() { return !!(state.event && state.event.booth && !STAFF); }
  /* everyone gets one magnet: camera, then name */
  function boothSingle() { return isBooth() && state.event.max_magnets === 1 && !state.addTo; }
  /* ...and with nothing to pay on the phone, the name is the last step */
  function boothQuick() { return boothSingle() && !payOnline(); }
  /* they ordered exactly one magnet at a one-photo booth: say "your magnet" */
  function oneMagnet() { return isBooth() && state.event.max_magnets === 1 && (state.myCount || 1) === 1; }
  /* Where "your photos" lives: the usual list, or the camera on a booth event. */
  function showPhotos(focus) {
    if (isBooth() && !state.items.length) { boothLive(); return; }
    if (boothSingle()) {
      /* one photo only: anything extra (say the limit changed since a saved draft) is let go */
      state.items.slice(1).forEach(function (x) { draftDropPhoto(x.id); });
      state.items = state.items.slice(0, 1); state.items[0].qty = Math.max(1, Math.min(GROUP_MAX, state.items[0].qty || 1));
      boothReview(state.items[0]); return;
    }
    show('view-photos', focus ? 'photos-title' : undefined);
  }
  function boothUi(mode) {   /* 'start' (the two choices) or 'review' (their photo on the magnet) */
    var review = mode === 'review', snapped = !!(booth.shot && booth.shot.snapped);
    $('booth-start').hidden = review;
    /* the first screen needs no empty square: the two buttons sit right under the text, on screen on small phones */
    $('booth-frame').classList.toggle('starting', !review);
    $('booth-shot').hidden = !review;
    $('booth-tag').hidden = !review;
    $('booth-review').hidden = !review;
    $('booth-back').hidden = review || boothSingle() || !state.items.length;
    $('booth-step').textContent = boothQuick() ? 'Step 1 of 2' : 'Step 1 of 3';
    $('booth-title').textContent = review ? 'Love it?' : 'Add your photo';
    $('booth-help').textContent = review ? 'This is the front of your magnet, exactly as it will be made. ' + (snapped ? 'Retake it as many times as you like.' : 'Tap Adjust to move it, zoom in, or fit the whole photo.')
      : phoneSent() >= 1 ? 'Your other photo is already in. To add one more, take a photo or choose one from your phone.'
      : 'Take a photo, or choose one from your phone. It becomes a 2 inch magnet.';
    $('booth-use').textContent = boothSingle() ? 'Love it! Use this photo' : 'Use this photo';
    $('booth-retake').textContent = snapped ? 'Retake' : 'Choose another';
    /* keep the picture and its buttons on screen together, without scrolling */
    if (review) { try { $('booth-step').scrollIntoView({ block: 'start' }); } catch (err) {} }
  }
  /* The first booth screen: take a photo now, or use one from the phone. */
  function boothLive() {
    booth.shot = null;
    show('view-booth');
    boothUi('start');
    note('booth-msg', '');
  }
  function boothDraw() {
    var it = booth.shot;
    unlockedBits(it);
    if (!it || state.items.indexOf(it) < 0) return;
    var c = $('booth-shot'), g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingQuality = 'high';
    C.drawFront(g, it, state.overlay, c.width);
  }
  function boothReview(it) {
    booth.shot = it;
    show('view-booth', 'booth-title');
    boothUi('review'); boothDraw();
  }
  /* a photo from the camera here (snapped), or one picked from the phone */
  async function boothTake(file, snapped, replace) {
    if (booth.loading) return false;
    booth.loading = true; $('booth-use').disabled = true; $('editor-done').disabled = true;
    var photo = null;
    try { photo = file ? await C.loadPhoto(file) : null; } catch (err) { photo = null; }
    booth.loading = false; $('booth-use').disabled = false; $('editor-done').disabled = false;
    /* the photo on screen stays until the new one is really ready */
    if (!photo) { boothSay(snapped ? 'That photo did not work. Please try again.' : 'We could not open that photo. Please try a different one.', 'bad'); return false; }
    if (replace) boothDrop();
    if (remaining() <= 0) { renderPhotos(); showPhotos(true); return false; }
    var it = await addPhoto(photo);
    it.snapped = !!snapped;
    note('booth-msg', ''); saveDraft();
    boothReview(it);
    /* straight to adjusting it; the review screen is there behind it, for coming back from the name step */
    if (FIRST_LOOK) { look = { items: [it], at: 0, expect: 1, loading: false, booth: true }; openEditor(it); }
    return true;
  }
  /* the same line on the booth screen and on the adjust screen over it */
  function boothSay(text, kind) { note('booth-msg', text, kind); if (state.editing) note('ed-msg', text, kind); }
  /* the photo on screen gives way to a new one (only once a new one is really chosen) */
  function boothDrop() {
    var it = booth.shot; booth.shot = null;
    if (it) { state.items = state.items.filter(function (x) { return x !== it; }); draftDropPhoto(it.id); saveDraft(); }
  }
  /* Take a photo now (and Retake): the phone's camera. Choose from my phone (and Choose another): their photos. */
  $('booth-file').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    boothSay('Getting your photo ready.');
    boothTake(f, true, !$('booth-review').hidden);   /* a retake replaces the photo on screen */
  });
  $('booth-pick').addEventListener('change', async function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    boothSay('Getting your photo ready.');
    await boothTake(f, false, !$('booth-review').hidden);
  });
  $('booth-retake').addEventListener('click', function () {
    /* straight back to the phone's camera (or its photos); the photo on screen stays if they back out */
    $(booth.shot && booth.shot.snapped ? 'booth-file' : 'booth-pick').click();
  });
  $('booth-exit').addEventListener('click', function () { boothDrop(); boothLive(); window.scrollTo(0, 0); });
  $('booth-adjust').addEventListener('click', function () { if (booth.shot) openEditor(booth.shot); });
  $('booth-use').addEventListener('click', function () {
    if (boothSingle()) { goName(); return; }
    renderPhotos(); show('view-photos', 'photos-title');
  });
  $('booth-more').addEventListener('click', function () { if (remaining() > 0) boothLive(); });
  $('booth-back').addEventListener('click', function () { renderPhotos(); show('view-photos', 'photos-title'); });

  /* ---------- photo booth: the last page ----------
     No order number (pickup is by name), no way to start another order (one per guest), and their
     picture to keep: Save my photo opens the phone's share sheet, where Save Image puts it in the camera roll. */
  function keepKey() { return 'sona-keep-' + slug; }
  var keep = null;   /* { id: order, pics: [JPEG data URLs] } */
  function keepMake(orderId, items) {
    var pics = [];
    items.slice(0, 4).forEach(function (it) {
      try {
        var c = document.createElement('canvas'), n = 1080; c.width = c.height = n;
        var g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, n, n); g.imageSmoothingQuality = 'high';
        C.drawFront(g, it, state.overlay, n);
        pics.push(c.toDataURL('image/jpeg', 0.88));
        c.width = c.height = 0;
      } catch (err) {}
    });
    keep = pics.length ? { id: orderId, pics: pics } : null;
    try { if (keep) localStorage.setItem(keepKey(), JSON.stringify(keep)); else localStorage.removeItem(keepKey()); } catch (err) {}
  }
  function keepLoad() {
    if (keep) return keep;
    try { var k = JSON.parse(localStorage.getItem(keepKey()) || 'null'); if (k && k.pics && k.pics.length) keep = k; } catch (err) {}
    return keep;
  }
  function boothDone() {
    var on = isBooth();
    $('done-nobox').hidden = on;
    if (on) { $('again').hidden = true; $('add-more').hidden = true; $('pay-again-note').textContent = 'Paying with cash instead? Bring it to the Sona Magnets table and tell us your name. We start your magnet as soon as you have paid.'; }
    var k = on ? keepLoad() : null, box = $('keep-pics');
    $('keep').hidden = !k;
    if (!k) return;
    box.replaceChildren();
    k.pics.forEach(function (u, i) { var im = new Image(); im.alt = 'Your magnet photo' + (k.pics.length > 1 ? ' ' + (i + 1) : ''); im.src = u; box.appendChild(im); });
    $('keep-save').textContent = k.pics.length > 1 ? 'Save my photos' : 'Save my photo';
    note('keep-msg', 'Keep it! You can also press and hold the picture to save it.');
  }
  function dataFile(u, name) {
    var bin = atob(u.split(',')[1]), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: 'image/jpeg' });
  }
  $('keep-save').addEventListener('click', async function () {
    var k = keepLoad(); if (!k) return;
    var files = [];
    try { files = k.pics.map(function (u, i) { return dataFile(u, 'sona-magnet' + (k.pics.length > 1 ? '-' + (i + 1) : '') + '.jpg'); }); } catch (err) {}
    /* the share sheet is the one-tap way into the camera roll (Save Image) */
    try {
      if (files.length && navigator.canShare && navigator.canShare({ files: files })) {
        await navigator.share({ files: files });
        note('keep-msg', 'Done! If you tapped Save Image, it is in your photos now.', 'good');
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;   /* they closed the share sheet */
    }
    /* older phones: download it, and say how to save it by hand */
    try {
      k.pics.forEach(function (u, i) {
        var a = document.createElement('a'); a.href = u; a.download = 'sona-magnet' + (k.pics.length > 1 ? '-' + (i + 1) : '') + '.jpg';
        document.body.appendChild(a); a.click(); a.remove();
      });
    } catch (err) {}
    note('keep-msg', 'Look in your downloads. Or press and hold the picture, then tap Save to Photos (or Download image).');
  });
  /* Photo booth: each phone may make up to per_phone magnets (one order each). There is no button for another:
     scanning the QR code again opens the camera while the phone is under its limit and the event is under its
     planned total, so everyone can still get a first one. */
  function phoneKey() { return 'sona-phone-' + slug; }
  function phoneSent() {
    var day = 12 * 3600 * 1000;
    try { var d = JSON.parse(localStorage.getItem(phoneKey()) || 'null'); if (d && Date.now() - d.at < day) return d.n || 0; } catch (err) {}
    /* a phone that ordered before this count existed */
    try { var s = JSON.parse(localStorage.getItem(storeKey()) || 'null'); if (s && s.id && Date.now() - s.at < day) return 1; } catch (err) {}
    return 0;
  }
  function phoneSet(n) { try { localStorage.setItem(phoneKey(), JSON.stringify({ n: Math.max(0, n), at: Date.now() })); } catch (err) {} }
  function perPhone() { return (state.event && state.event.per_phone) || 1; }
  function extrasGone() { var ev = state.event; return !!(ev && ev.planned && (ev.claimed || 0) >= ev.planned); }
  function canAnother() { return isBooth() && perPhone() > 1 && phoneSent() >= 1 && phoneSent() < perPhone() && !extrasGone(); }
  /* One order per guest: coming back to the page shows the order they already sent, not the camera. */
  async function boothAlready() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(storeKey()) || 'null'); } catch (err) {}
    if (!saved || !saved.id || Date.now() - saved.at > 12 * 3600 * 1000) return false;
    var p = null, failed = false;
    try {
      var r = await sb.rpc('order_progress', { p_order_id: saved.id });
      if (r.error) failed = true; else p = r.data && r.data[0];
    } catch (err) { failed = true; }
    /* the order is gone (staff removed it): they may take a new photo */
    if (!failed && !p) { var had = phoneSent(); try { localStorage.removeItem(storeKey()); localStorage.removeItem(keepKey()); } catch (err) {} keep = null; phoneSet(had - 1); return false; }
    $('done-hello').textContent = p && p.status === 'done' ? 'Enjoy your magnet, ' + saved.name + '!' : 'You are all set, ' + saved.name + '!';
    $('done-totalbox').hidden = true; $('pay-again').hidden = true; $('pay-phone-box').hidden = true;
    state.myCount = saved.count || 1;
    var many = (saved.count || 1) > 1;
    $('done-text').textContent = 'It is 1 magnet per person at this event, and ' + (many ? 'yours are ' : 'yours is ') + (p && p.status === 'done' ? 'already picked up.' : 'on the way. ' + doneText(saved.count, false, true));
    $('last-order').hidden = true;
    show('view-done');
    track(saved.id);
    if (saved.payId) {
      sb.rpc('order_payment', { p_order_id: saved.payId }).then(function (res) {
        var pay = res.data && res.data[0];
        if (!pay || pay.paid || (pay.pay_status !== 'pending' && pay.pay_status !== 'failed')) return;
        $('done-hello').textContent = 'One more step, ' + saved.name + ': pay for your magnet';
        if (pay.pay_url) { $('pay-link').href = pay.pay_url; $('pay-again').hidden = false; }
        else squareCall('create', saved.payId).then(function (d) { if (d && d.url) { $('pay-link').href = d.url; $('pay-again').hidden = false; } }, function () {});
      }, function () {});
    }
    return true;
  }

  /* ---------- step 2: name ---------- */
  function goName() {
    if (!state.items.length) return;
    var hint = state.event.show_prices === false ? '' : packHint(inOrder(), boothSingle() ? GROUP_MAX : state.event.max_magnets);
    if (hint && boothSingle()) hint = '';   /* the people count is set on the next screen, so nothing to nudge here */
    if (hint) {
      $('deal').hidden = false; $('deal').textContent = hint; $('deal').className = 'deal stop';
      try { $('deal').scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) {}
      return;
    }
    note('form-msg', '');
    if (state.addTo) { $('guest-name').value = state.addTo.name; goCheck(); return; }
    var n = inOrder(), cost = priceOf(n);
    /* photo booth with one photo: show it again, and when nothing is paid on the phone this is the last step */
    var single = boothSingle(), quick = boothQuick();
    $('booth-mini').hidden = !single;
    if (single) { var mg = $('booth-mini-pic').getContext('2d'); mg.fillStyle = '#fff'; mg.fillRect(0, 0, 240, 240); mg.imageSmoothingQuality = 'high'; C.drawFront(mg, state.items[0], state.overlay, 240); }
    $('name-step').textContent = quick ? 'Step 2 of 2' : 'Step 2 of 3';
    $('to-check').textContent = quick ? 'Send my photo' : 'Next';
    $('back-photos').textContent = single ? (state.items[0].snapped ? 'Retake or adjust my photo' : 'Change or adjust my photo') : 'Add or change photos';
    $('group-box').hidden = !single;
    nameTotals();
    show('view-name', 'guest-name');
  }
  /* the name step's count and total, which change with the number of people on a booth event */
  function nameTotals() {
    var n = inOrder(), cost = priceOf(n), single = boothSingle();
    if (single) {
      $('group-n').textContent = String(state.items[0].qty);
      $('group-less').disabled = state.items[0].qty <= 1; $('group-more').disabled = state.items[0].qty >= GROUP_MAX;
    }
    $('name-label').textContent = !single ? 'We use this name when you pick up your ' + (n === 1 ? 'magnet' : 'magnets') : n === 1 ? 'So we can keep track of your magnet' : 'So we can keep track of your magnets';
    $('name-count').textContent = 'Your order: ' + plural(n, 'magnet');
    $('name-total').textContent = cost != null ? C.money(cost) : '';
  }
  function groupStep(by) {
    if (!boothSingle() || !state.items.length) return;
    var it = state.items[0];
    it.qty = Math.max(1, Math.min(GROUP_MAX, it.qty + by));
    nameTotals(); saveDraft();
  }
  $('group-less').addEventListener('click', function () { groupStep(-1); });
  $('group-more').addEventListener('click', function () { groupStep(1); });

  /* ---------- step 3: one last look ---------- */
  function goCheck(e) {
    if (e) e.preventDefault();
    saveDraft();
    var name = $('guest-name').value.trim();
    if (!name) { note('form-msg', 'Please type your name.', 'bad'); $('guest-name').focus(); return; }
    if (!state.items.length || (!boothSingle() && state.event.show_prices !== false && packHint(inOrder(), state.event.max_magnets))) { renderPhotos(); showPhotos(true); return; }
    var ul = $('proofs'), n = inOrder(), cost = priceOf(n), ratio = CFG.crop.photo / CFG.crop.face;
    $('check-lead').textContent = n === 1 ? 'This is exactly how your magnet will look. Once it is made, we cannot change it.' : 'This is exactly how your magnets will look. Once they are made, we cannot change them.';
    ul.replaceChildren();
    state.items.forEach(function (it, idx) {
      var li = el('li', 'proof');
      var cv = document.createElement('canvas'), px = 360, full = px * ratio;
      cv.width = cv.height = px;
      cv.setAttribute('role', 'img');
      cv.setAttribute('aria-label', 'Magnet ' + (idx + 1) + ' as it will be made');
      var g = cv.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, px, px);
      g.imageSmoothingQuality = 'high';
      /* show only the front of the magnet, the same as every other picture on screen */
      C.drawCrop(g, it, (px - full) / 2, (px - full) / 2, full);
      C.drawOverlay(g, C.overlayFor(state.overlay, it), (px - full) / 2, (px - full) / 2, full);   /* moved, resized or removed on this photo */
      /* tapping the picture adjusts it, the same as the Adjust button under it */
      var pic = el('button', 'proofpic'); pic.type = 'button';
      pic.setAttribute('aria-label', 'Adjust magnet ' + (idx + 1));
      pic.appendChild(cv);
      pic.addEventListener('click', function () { state.returnToCheck = true; openEditor(it); });
      li.appendChild(pic);
      li.appendChild(el('p', null, it.qty === 1 ? '1 magnet' : it.qty + ' magnets of this photo'));
      if (state.overlay && it.ovOff) li.appendChild(el('p', 'nooverlay-note', 'No overlay on this magnet. Tap the picture to add it back.'));
      var fix = el('button', 'btn small', 'Adjust'); fix.type = 'button';
      fix.addEventListener('click', function () { state.returnToCheck = true; openEditor(it); });
      li.appendChild(fix);
      if (notSquare(it)) li.appendChild(fitButton(it, idx, goCheck));
      ul.appendChild(li);
    });
    $('summary').textContent = state.addTo
      ? plural(total(), 'new magnet') + ' added to order ' + state.addTo.no + ', so ' + plural(n, 'magnet') + ' in all for ' + name
      : plural(n, 'magnet') + ' for ' + name;
    $('check-total').textContent = cost != null ? 'Total ' + C.money(cost) : '';
    var online = payOnline() && cost != null;
    /* events without online payment: no payment line at all (they do not pay at the table either) */
    $('check-pay').textContent = online ? 'We start making your magnets as soon as you have paid.' : '';
    $('check-pay').hidden = !online;
    $('pay-methods').hidden = !online;
    /* cash is still fine, but it is tucked away: the order waits until it is paid at the table */
    $('cash-box').hidden = !online || STAFF; $('cash-box').open = false;
    /* a single magnet gets a simple $1 / $2 / $3 tip choice here; bigger orders see Square's own tip choice */
    var pickTip = online && !STAFF && state.event.tips && n === 1;
    state.check = { cost: cost, online: online, pickTip: pickTip, adding: !!state.addTo, n: n };
    if (!pickTip) { state.tip = 0; state.tipChosen = false; }
    $('tip-box').hidden = !pickTip;
    $('tip-note').hidden = !(online && state.event.tips) || pickTip;
    showTip();
    note('check-msg', '');
    show('view-check', 'check-title');
  }
  /* The whole photo goes up (scaled to a sensible size) along with how it was framed,
     so staff can re-frame it later if the crop turns out wrong. */
  function renderBlob(it) {
    if (it.blob) return Promise.resolve(it.blob);
    return new Promise(function (resolve) {
      var k = Math.min(1, CFG.uploadPx / Math.max(it.iw, it.ih)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(it.iw * k)); c.height = Math.max(1, Math.round(it.ih * k));
      var g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.imageSmoothingQuality = 'high';
      g.drawImage(it.img, 0, 0, c.width, c.height);
      c.toBlob(function (b) { resolve(b); }, 'image/jpeg', 0.88);
    });
  }
  function friendly(err) {
    var m = String((err && err.message) || err || '');
    if (m.indexOf('EVENT_CLOSED') >= 0) return 'This event just stopped taking orders. Please ask us at the Sona Magnets table.';
    if (m.indexOf('TOO_MANY') >= 0 || m.indexOf('BAD_PHOTOS') >= 0) return 'That is more magnets than one order allows. Go back, remove a photo, and try again.';
    if (m.indexOf('BAD_NAME') >= 0) return 'Please type your name.';
    if (m.indexOf('MISSING_UPLOAD') >= 0) return 'A photo did not finish sending. Tap the yellow button to try again.';
    if (m.indexOf('ORDER_GONE') >= 0) return 'This order was removed on the staff page, so nothing was added. Go back to the staff page to start a new order.';
    if (m.indexOf('NOT_STAFF') >= 0 || m.indexOf('JWT') >= 0) return 'You are not signed in any more. Sign in on the staff page in this browser, then come back and press the button again. Your photos are kept.';
    return 'Your order did not go through, most likely because of a weak signal. Tap the yellow button to try again, or ask us at the table.';
  }
  function progress(text, done, of) {
    $('sending-text').textContent = text;
    $('sending-bar').style.width = Math.round(100 * done / of) + '%';
  }
  async function uploadOne(it, path) {
    var blob = await renderBlob(it), last = null;
    if (!blob) throw new Error('RENDER');
    for (var attempt = 0; attempt < 3; attempt++) {
      var up = await sb.storage.from('uploads').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
      if (!up.error) return;
      /* "already exists" means an earlier try got through after all */
      if (/exist|duplicate/i.test(String(up.error.message || '')) || up.error.statusCode === '409') return;
      last = up.error;
      await wait(1200 * (attempt + 1));
    }
    throw last;
  }
  function showTip() {
    var c = state.check || {}, tip = c.pickTip ? (state.tip || 0) : 0;
    Array.prototype.forEach.call(document.querySelectorAll('#tip-box [data-tip]'), function (b) {
      b.setAttribute('aria-pressed', String(!!state.tipChosen && Number(b.getAttribute('data-tip')) === tip));
    });
    if (c.cost != null) $('check-total').textContent = 'Total ' + C.money(c.cost + tip) + (tip ? ' with a ' + C.money(tip) + ' tip' : '');
    if (c.cost != null) $('cash-amount').textContent = C.money(c.cost);
    $('submit').textContent = STAFF ? 'Add to the print queue'
      : c.adding ? (c.online ? 'Pay ' + C.money(c.cost) + ' for all ' + plural(c.n, 'magnet') : 'Add these to my order')
      : c.online ? 'Pay ' + C.money(c.cost + tip) + ' and make my magnets' : 'Yes, make my magnets';
  }
  Array.prototype.forEach.call(document.querySelectorAll('#tip-box [data-tip]'), function (b) {
    b.addEventListener('click', function () { state.tip = Number(b.getAttribute('data-tip')) || 0; state.tipChosen = true; showTip(); });
  });
  async function send(e, cash) {
    if (e && e.preventDefault) e.preventDefault();
    if (state.sending) return;
    cash = cash === true && !STAFF;
    var name = $('guest-name').value.trim();
    if (!name) { show('view-name', 'guest-name'); return; }
    if (!state.items.length) { showPhotos(true); return; }
    state.sending = true;
    $('submit').disabled = true; $('submit-cash').disabled = true; note('check-msg', '');
    var steps = state.items.length + 1;
    progress('Getting started.', 0, steps);
    $('sending').hidden = false;
    try {
      if (!state.orderId) state.orderId = C.uuid();
      for (var i = 0; i < state.items.length; i++) {
        var it = state.items[i];
        progress('Sending photo ' + (i + 1) + ' of ' + state.items.length + '.', i, steps);
        if (it.uploaded) continue;
        var path = state.event.id + '/' + state.orderId + '/' + (state.addTo ? 'add' + state.addTo.stamp + '-' : '') + it.id + '.jpg';
        await uploadOne(it, path);
        it.uploaded = path;
        saveDraft();
      }
      progress('Almost done.', state.items.length, steps);
      var res = null;
      for (var attempt = 0; attempt < 3; attempt++) {
        var photos = state.items.map(function (x) {
          var row = { path: x.uploaded, qty: x.qty, zoom: x.zoom, cx: x.cx, cy: x.cy, fit: !!x.fit, fit_zoom: x.fz || 1, fit_x: x.fx == null ? 0.5 : x.fx, fit_y: x.fy == null ? 0.5 : x.fy };
          if (ovLocked()) unlockedBits(x);
          if (state.overlay && x.ovOff) row.ov_off = true;
          else if (state.overlay && x.os != null && isFinite(x.os)) { row.ov_scale = x.os; row.ov_x = x.ox == null ? 0.5 : x.ox; row.ov_y = x.oy == null ? 0.5 : x.oy; }
          return row;
        });
        res = state.addTo && STAFF
          ? await staffAdd(photos)
          : state.addTo
          ? await sb.rpc('add_to_order', { p_order_id: state.orderId, p_photos: photos })
          : STAFF
          ? await sb.rpc('staff_submit_order', { p_event_id: state.event.id, p_order_id: state.orderId, p_name: name, p_photos: photos, p_note: $('guest-note').value.trim() })
          : await sb.rpc('submit_order', {
              p_slug: slug, p_order_id: state.orderId, p_name: name,
              p_contact: $('guest-contact').value.trim(), p_photos: photos, p_note: $('guest-note').value.trim()
            });
        if (!res.error || /EVENT_CLOSED|TOO_MANY|BAD_|NOT_STAFF|ALREADY_|ORDER_GONE/.test(String(res.error.message || ''))) break;
        await wait(1200 * (attempt + 1));
      }
      if (res.error && state.addTo && !STAFF && /ALREADY_|BAD_ORDER/.test(String(res.error.message || ''))) {
        /* the order was paid or started printing meanwhile: these photos become their own order */
        var was = state.addTo.no;
        state.addTo = null; state.orderId = null;
        state.items.forEach(function (x) { x.uploaded = null; });
        saveDraft();
        $('sending').hidden = true; state.sending = false; $('submit').disabled = false; $('submit-cash').disabled = false;
        goCheck();
        note('check-msg', 'Order ' + was + ' is already paid or being made, so these photos will be a new order. Tap the yellow button to send them.', 'bad');
        return;
      }
      if (res.error) throw res.error;
      var adding = !!state.addTo, orderNo = adding ? res.data && res.data[0] && res.data[0].order_no : res.data;
      var count = adding ? (res.data && res.data[0] && res.data[0].magnets) || inOrder() : total(), orderId = state.orderId, tip = !cash && state.check && state.check.pickTip ? (state.tip || 0) : 0;
      $('done-hello').textContent = adding ? 'Added to your order, ' + name + '!' : 'You are all set, ' + name + '!';
      $('done-no').textContent = orderNo;
      var cost = priceOf(count);
      $('done-total').textContent = cost != null ? C.money(cost) : '';
      $('done-totalbox').hidden = cost == null;
      $('done-pay').textContent = '';
      $('done-pay').hidden = true;
      $('pay-again').hidden = true; $('pay-phone-box').hidden = true;
      $('done-text').textContent = (adding ? 'Order ' + orderNo + ' now has ' + plural(count, 'magnet') + '. ' : '') + doneText(count);
      /* paying cash: the order waits until it is paid at the table, so say so plainly */
      if (cash && cost != null) payAtTableScreen(orderId, orderNo, cost, adding ? count : 0, 'cash');
      var online = payOnline() && cost != null && !cash;
      /* online payment may have been switched on after this page opened: the server knows for sure */
      if (!online && !cash && !STAFF && cost != null) {
        try {
          var ps = await sb.rpc('order_payment', { p_order_id: orderId });
          if (ps.data && ps.data[0] && ps.data[0].pay_status === 'pending') online = true;
        } catch (err) {}
      }
      if (!STAFF && isBooth()) { phoneSet(phoneSent() + 1); state.event.claimed = (state.event.claimed || 0) + count; }
      if (!STAFF) try { localStorage.setItem(storeKey(), JSON.stringify({ no: orderNo, id: orderId, name: name, count: count, at: Date.now(), payId: online || (cash && payOnline()) ? orderId : null })); } catch (err) {}
      if (!STAFF && !online) track(orderId);
      if (STAFF) {
        $('done-hello').textContent = 'Added to the print queue';
        $('done-text').textContent = plural(count, 'magnet') + ' for "' + name + '". It is on the staff page now, ready to print with everything else.';
        if (adding) {
          $('done-hello').textContent = 'Added to order ' + orderNo;
          $('done-text').textContent = plural(total(), 'new magnet') + ' for "' + name + '", ' + plural(count, 'magnet') + ' in all. ' + (total() === 1 ? 'The new one is' : 'The new ones are') + ' under To print on the staff page.';
        }
      }
      if (STAFF) { state.lastSent = { id: orderId, no: orderNo, name: name, items: state.items.slice(), adding: adding }; resetPrint(); $('print-box').hidden = false; }
      /* photo booth: keep their picture on this phone, for the Save button on the last page */
      state.myCount = count;
      if (isBooth()) keepMake(orderId, state.items);
      state.items = []; state.orderId = null; state.tip = 0; state.tipChosen = false; state.addTo = null;
      await draftClear();
      if (online) {
        /* the order is in; now off to Square's secure page to pay, which comes back here afterwards */
        progress('Opening the payment page.', steps, steps);
        try {
          var pay = await squareCall('create', orderId, tip);
          if (pay.url) { location.href = pay.url; return; }
        } catch (err) {}
        payAtTableScreen(orderId, orderNo, cost, adding ? count : 0, 'failed');
        track(orderId);
      }
      $('last-order').hidden = true;
      $('sending').hidden = true;
      show('view-done');
    } catch (err) {
      $('sending').hidden = true;
      note('check-msg', friendly(err), 'bad');
    }
    state.sending = false; $('submit').disabled = false; $('submit-cash').disabled = false;
  }
  /* Done screen for an online-payment order that is paid at the table instead: nothing is made until then.
     why: 'cash' (guest chose cash) or 'failed' (the Square page did not open) */
  function payAtTableScreen(orderId, orderNo, cost, nowHas, why) {
    $('done-hello').textContent = 'Almost done! One more step';
    $('done-total').textContent = C.money(cost); $('done-totalbox').hidden = false;
    $('done-pay').hidden = false;
    $('done-pay').textContent = why === 'cash' ? 'Pay with cash at the Sona Magnets table.'
      : 'The payment page did not open. Please pay at the Sona Magnets table.';
    $('done-text').textContent = (nowHas ? 'Order ' + orderNo + ' now has ' + plural(nowHas, 'magnet') + '. ' : '') +
      (isBooth() ? 'Tell us your name.' : 'Tell us your name or order number ' + orderNo + '.') + ' We start making your magnets as soon as you have paid.';
    /* on an online-payment event they can still change their mind and pay on the phone */
    state.payingId = orderId;
    $('pay-phone').textContent = why === 'failed' ? 'Try paying on my phone again' : 'Pay on my phone instead';
    $('pay-phone').disabled = false; note('pay-phone-msg', '');
    $('pay-phone-box').hidden = !payOnline();
  }

  /* ---------- start ---------- */
  $('order-form').addEventListener('submit', function (e) {
    /* photo booth, one photo, nothing to pay on the phone: they have already seen their magnet, so send it */
    if (!boothQuick()) { goCheck(e); return; }
    e.preventDefault();
    if (!$('guest-name').value.trim()) { note('form-msg', 'Please type your name.', 'bad'); $('guest-name').focus(); return; }
    saveDraft(); send();
  });
  $('submit').addEventListener('click', send);
  $('submit-cash').addEventListener('click', function (e) { send(e, true); });
  $('check-back').addEventListener('click', function () { renderPhotos(); showPhotos(true); });
  /* add more photos to the order just sent: a fresh page set up for adding */
  function goAdd() { if (tracking.id) location.assign(location.pathname + '?add=' + encodeURIComponent(tracking.id)); }
  $('add-more').addEventListener('click', goAdd);
  $('pay-phone').addEventListener('click', async function () {
    var id = state.payingId, btn = this; if (!id) return;
    btn.disabled = true; note('pay-phone-msg', 'Opening the payment page.');
    try {
      var pay = await squareCall('create', id);
      if (pay.url) { location.href = pay.url; return; }
    } catch (err) {}
    btn.disabled = false;
    note('pay-phone-msg', 'The payment page did not open. Please pay at the Sona Magnets table.', 'bad');
  });
  $('last-add').addEventListener('click', goAdd);
  $('addto-cancel').addEventListener('click', async function () {
    if (STAFF) { state.items = []; await draftClear(); location.assign('/admin?event=' + encodeURIComponent(slug)); return; }
    state.addTo = null; state.orderId = null;
    state.items.forEach(function (x) { x.uploaded = null; });
    if (state.items.length) saveDraft(); else await draftClear();
    note('photo-msg', ''); renderPhotos(); showLastOrder(); showPhotos(true);
  });
  $('file-input').addEventListener('change', function () { addFiles(this.files); this.value = ''; });
  $('to-name').addEventListener('click', goName);
  $('guest-name').addEventListener('input', function () { note('form-msg', ''); saveDraft(); });
  $('guest-contact').addEventListener('input', saveDraft);
  $('guest-note').addEventListener('input', saveDraft);
  $('draft-clear').addEventListener('click', async function () {
    state.items = []; state.orderId = null; state.nextId = 1;
    $('guest-name').value = ''; $('guest-contact').value = ''; $('guest-note').value = '';
    await draftClear();
    note('photo-msg', ''); renderPhotos();
  });
  $('note-open').addEventListener('click', function () { this.hidden = true; $('note-wrap').hidden = false; $('guest-note').focus(); });
  $('back-photos').addEventListener('click', function () { showPhotos(true); });
  $('again').addEventListener('click', function () {
    /* after coming back from Square the page skipped its usual set-up, so start it fresh */
    if (state.fromSquare) { location.assign(location.pathname); return; }
    if (STAFF_ADD) { location.assign(location.pathname + '?staff=1'); return; }   /* a new order, not this one again */
    $('track').hidden = true; $('add-more').hidden = true; $('print-box').hidden = true; state.lastSent = null; resetPrint();
    $('guest-name').value = ''; $('guest-note').value = ''; $('note-wrap').hidden = true; $('note-open').hidden = false; renderPhotos(); showLastOrder(); showPhotos(true); });

  (async function start() {
    if (!window.supabase || !slug) {
      $('event-name').textContent = 'Sona Magnets';
      closed('This link is not working', slug ? 'The page could not load. Please check your signal, then close this page and scan the code again.' : 'Scan the QR code at the Sona Magnets table to place an order.');
      return;
    }
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: STAFF, autoRefreshToken: STAFF, detectSessionInUrl: false } });
    if (STAFF) { await startStaff(); return; }
    var res = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      res = await sb.rpc('get_event', { p_slug: slug });
      if (!res.error) break;
      await wait(1000 * (attempt + 1));
    }
    var ev = res.data && res.data[0];
    if (res.error) { $('event-name').textContent = 'Sona Magnets'; closed('The page could not load', 'Please check your signal, then close this page and scan the code again.'); return; }
    if (!ev) { $('event-name').textContent = 'Sona Magnets'; closed('Event not found', 'This order link is not active. Please ask us at the Sona Magnets table for the current QR code.'); return; }
    state.event = ev;
    document.title = ev.name + ' | Sona Magnets';
    $('event-name').textContent = ev.name;
    var one = !!ev.booth && !STAFF && ev.max_magnets === 1;
    $('welcome').textContent = ev.welcome || (one ? (ev.kind === 'private' ? 'Your photo, made into a magnet. 1 magnet per person, ready before the end of the event.' : 'Your photo, made into a magnet in 10-15 minutes. 1 magnet per person.') : ev.kind === 'private' ? 'Your photos, made into magnets. Pick them up before the end of the event.' : 'Your photos, made into magnets in 10-15 minutes while you shop around.');
    var back = new URLSearchParams(location.search).get('paid');
    if (back && /^[0-9a-f-]{36}$/i.test(back)) { returnFromSquare(back); return; }
    /* scanning again while this phone is under its limit: a fresh magnet, not the last page */
    var another = canAnother();
    if (isBooth() && !another && !new URLSearchParams(location.search).get('add') && await boothAlready()) return;
    if (ev.status !== 'live') { closed('Orders are closed', 'This event is not taking photo orders right now. Please ask us at the Sona Magnets table.'); return; }
    $('contact-wrap').hidden = !ev.ask_contact;
    if (ev.overlay_path) {
      var pic = await C.loadOverlayImage(C.overlayUrl(ev.overlay_path));
      if (pic) state.overlay = { img: pic.img, iw: pic.iw, ih: pic.ih, scale: Number(ev.overlay_scale) || 1, cx: ev.overlay_x == null ? 0.5 : Number(ev.overlay_x), cy: ev.overlay_y == null ? 0.5 : Number(ev.overlay_y) };
    }
    await draftRestore();
    /* making another magnet: they already gave their name */
    if (another) try { var last = JSON.parse(localStorage.getItem(storeKey()) || 'null'); if (last && last.name && !$('guest-name').value) $('guest-name').value = last.name; } catch (err) {}
    var addId = new URLSearchParams(location.search).get('add');
    if (addId) {
      try { history.replaceState(null, '', location.pathname); } catch (err) {}
      if (/^[0-9a-f-]{36}$/i.test(addId)) await startAdding(addId);
    }
    renderPhotos();
    showLastOrder();
    showPhotos();
  })();

  /* ---------- staff: print the order just added, right here ----------
     The same sheets as the staff page, from the photos still on this phone. It opens as a PDF in a
     new tab (or with Open and Print buttons in the home screen app) and is marked as printed,
     so the other phone does not print it again. */
  var printed = { busy: false, url: null, file: null, rows: null, out: null, marked: false };
  function deviceId() {
    var id = null;
    try { id = localStorage.getItem('sona-device'); } catch (err) {}
    if (!id || id.length < 8) { id = 'dev-' + C.uuid(); try { localStorage.setItem('sona-device', id); } catch (err) {} }
    return id;
  }
  /* the same names the staff page uses; an iPad reports itself as a Mac with a touch screen */
  function deviceKind() {
    var ua = navigator.userAgent || '';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/Android/.test(ua)) return 'Android';
    return /Mac/.test(ua) ? 'Mac' : 'computer';
  }
  function asApp() { try { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch (err) { return false; } }
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script'); s.src = src;
      s.onload = resolve; s.onerror = function () { reject(new Error('SCRIPT')); };
      document.head.appendChild(s);
    });
  }
  var printLibs = null;
  function loadPrintLibs() {
    if (!printLibs) printLibs = Promise.all([
      window.jspdf ? null : loadScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'),
      window.SonaSheet ? null : loadScript('/sheet.js')
    ]).catch(function (err) { printLibs = null; throw err; });
    return printLibs;
  }
  function openTab() {
    if (asApp()) return null;
    try {
      var w = window.open('', '_blank');
      if (!w) return null;
      w.document.write('<!DOCTYPE html><title>Sona Magnets sheet</title><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<body style="margin:0;padding:32px;font:600 20px system-ui,sans-serif;color:#1B1F3B;background:#FDF8EE">Building your sheet. One moment.</body>');
      w.document.close();
      return w;
    } catch (err) { return null; }
  }
  function closeTab(w) { try { if (w && !w.closed) w.close(); } catch (err) {} }
  function resetPrint() {
    if (printed.url) { try { URL.revokeObjectURL(printed.url); } catch (err) {} }
    printed = { busy: false, url: null, file: null, rows: null, out: null, marked: false };
    $('print-now').hidden = false; $('print-now').disabled = false; $('print-now').textContent = state.lastSent && state.lastSent.adding ? 'Print just the new magnets now' : 'Print this order now';
    $('print-links').hidden = true; note('print-msg', '');
  }
  async function saveSheet(blob) {
    var job = printed;   /* a slow save must not land on the next order */
    var work = (async function () {
      /* named like the staff page's sheets (-d<drawing version>-), so Print history knows it is safe to reprint */
      var path = state.event.id + '/' + Date.now() + '-d' + ((window.SONA && window.SONA.draw) || 1) + '-' + Math.random().toString(36).slice(2, 8) + '.pdf';
      var up = await sb.storage.from('sheets').upload(path, blob, { contentType: 'application/pdf', upsert: false });
      if (up.error) return null;
      var signed = await sb.storage.from('sheets').createSignedUrl(path, 12 * 3600);
      if (signed.error || !signed.data) return null;
      job.path = path;
      return signed.data.signedUrl;
    })().catch(function () { return null; });
    return Promise.race([work, wait(25000).then(function () { return null; })]);
  }
  async function markPrinted() {
    if (printed.marked || !printed.rows) return;
    printed.marked = true;
    var ids = printed.rows.map(function (p) { return p.id; }), last = state.lastSent;
    var r = await sb.from('order_photos').update({ printed_at: new Date().toISOString(), claimed_at: null, claimed_by: null }).in('id', ids);
    if (r.error) { printed.marked = false; note('print-msg', 'The PDF is ready, but the order could not be marked as printed. Mark it on the staff page.', 'bad'); return; }
    /* the same record the staff page keeps, so Reprint last sheet and Print history include this sheet */
    var dev = deviceId();
    sb.from('print_log').insert({ event_id: state.event.id, sheets: printed.out.sheets || 0, magnets: printed.out.magnets || 0, device: dev,
      device_label: deviceKind() + ' ' + dev.slice(4, 8), path: printed.path || null,
      names: last ? ('#' + last.no + ' ' + (last.name || '')).trim().slice(0, 200) : null }).then(function () {}, function () {});
    /* photos were added to an order: it is only finished once nothing else in it is waiting */
    var rest = last && last.adding ? await sb.from('order_photos').select('id').eq('order_id', last.id).is('printed_at', null).limit(1) : null;
    if (last && !(rest && (rest.error || rest.data.length))) await sb.from('orders').update({ status: 'printed' }).eq('id', last.id).eq('status', 'new');
    note('print-msg', 'Marked as printed on the staff page. Print at 100% (Actual size) on Letter paper. On an iPhone: Share, then Print.', 'good');
  }
  async function printNow() {
    var last = state.lastSent;
    if (!last || printed.busy) return;
    printed.busy = true; $('print-now').disabled = true;
    var tab = openTab(), claimed = [];
    note('print-msg', 'Building the PDF.');
    try {
      await loadPrintLibs();
      if (state.event.overlay_path && !state.overlay) {
        var pic = await C.loadOverlayImage(C.overlayUrl(state.event.overlay_path));
        if (!pic) throw new Error('OVERLAY');
        var ev = state.event;
        state.overlay = { img: pic.img, iw: pic.iw, ih: pic.ih, scale: Number(ev.overlay_scale) || 1, cx: ev.overlay_x == null ? 0.5 : Number(ev.overlay_x), cy: ev.overlay_y == null ? 0.5 : Number(ev.overlay_y) };
      }
      var T = window.SonaSheet.template(CFG.template);
      var r = await sb.from('order_photos').select('id, path, qty, printed_at').eq('order_id', last.id);
      if (r.error) throw r.error;
      var rows = r.data || [];
      if (last.adding) rows = rows.filter(function (p) { return last.items.some(function (x) { return x.uploaded === p.path; }); });
      if (!rows.length) throw new Error('EMPTY');
      /* reserve the magnets first, so the other phone cannot put them on its own sheet */
      var need = rows.filter(function (p) { return !p.printed_at; }).map(function (p) { return p.id; });
      if (need.length) {
        var got = await sb.rpc('claim_photos', { p_ids: need, p_device: deviceId() });
        if (got.error) throw got.error;
        claimed = (got.data || []).map(function (x) { return typeof x === 'string' ? x : (x && (x.id || x.claim_photos)); });
        if (claimed.length < need.length) {
          sb.rpc('release_photos', { p_ids: claimed, p_device: deviceId() }).then(function () {}, function () {});
          closeTab(tab); printed.busy = false; $('print-now').disabled = false;
          note('print-msg', 'The other phone is printing this order right now, so it was not printed again here.', 'bad');
          return;
        }
      }
      var px = Math.round(T.photo * (CFG.printPpi || 360)), images = {}, slots = [];
      var lift = await C.loadLift(sb);
      for (var ri = 0; ri < rows.length; ri++) {
        var p = rows[ri];
        var it = last.items.filter(function (x) { return x.uploaded === p.path; })[0];
        if (!it) throw new Error('MISSING');
        /* print from the full-quality photo that was sent, not the lighter copy on screen */
        var full = it.blob ? await C.decode(it.blob) : null;
        var src = full ? Object.assign({}, it, { img: full, iw: full.naturalWidth, ih: full.naturalHeight }) : it;
        var c = document.createElement('canvas'); c.width = c.height = px;
        var g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, px, px); g.imageSmoothingQuality = 'high';
        C.drawCrop(g, src, 0, 0, px);
        if (lift) C.brighten(g, px, lift);
        C.drawOverlay(g, C.overlayFor(state.overlay, it), 0, 0, px);
        images[p.id] = c.toDataURL('image/jpeg', 0.95);
        c.width = c.height = 0;
        if (full) URL.revokeObjectURL(full.src);
        for (var i = 0; i < p.qty; i++) slots.push(p);
      }
      var stamp = new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      var out = window.SonaSheet.buildPdf(T, slots, {
        image: function (p) { return images[p.id]; },
        key: function (p) { return p.id; },
        label: function () { return '#' + last.no + ' ' + last.name; }
      }, state.event.name + '  |  ' + stamp + (lift ? '  |  Brighten ' + lift : ''));
      var url = URL.createObjectURL(out.blob);
      var link = await saveSheet(out.blob), href = link || url, opened = false;
      if (tab && !tab.closed) { try { tab.location.replace(href); opened = true; } catch (err) { opened = false; } }
      printed.url = url; printed.rows = rows; printed.out = out;
      try { printed.file = new File([out.blob], 'sona-order-' + last.no + '.pdf', { type: 'application/pdf' }); } catch (err) { printed.file = null; }
      var share = false;
      try { share = !!(printed.file && navigator.share && navigator.canShare && navigator.canShare({ files: [printed.file] })); } catch (err) { share = false; }
      $('print-share').hidden = !share;
      $('print-open').href = href; $('print-open').textContent = opened ? 'Open PDF again' : 'Open PDF to print';
      $('print-open').className = 'btn' + (share && asApp() ? '' : ' primary');
      $('print-save').href = url; $('print-save').download = 'sona-order-' + last.no + '.pdf';
      $('print-links').hidden = false; $('print-now').hidden = true;
      note('print-msg', (opened ? 'Opened in a new tab: ' : 'Ready: ') + plural(out.magnets, 'magnet') + ' on ' + plural(out.sheets, 'sheet') + '.');
      if (opened) await markPrinted();
    } catch (err) {
      closeTab(tab);
      if (claimed.length) sb.rpc('release_photos', { p_ids: claimed, p_device: deviceId() }).then(function () {}, function () {});
      $('print-now').disabled = false;
      var m = String(err && err.message);
      note('print-msg', m === 'OVERLAY' ? 'The overlay for this event could not load, so no sheet was made. Check the connection and try again.'
        : m === 'MISSING' ? 'This phone no longer has the photos. Print the order from the staff page instead.'
        : 'The PDF could not be built. Check the connection and try again, or print it from the staff page.', 'bad');
    }
    printed.busy = false;
  }
  $('print-now').addEventListener('click', printNow);
  $('print-open').addEventListener('click', function () { markPrinted(); });
  $('print-save').addEventListener('click', function () { markPrinted(); });
  $('print-share').addEventListener('click', function () {
    if (printed.file) navigator.share({ files: [printed.file], title: 'Sona Magnets order' }).then(function () { markPrinted(); }, function () {});
  });

  /* Set this page up to add photos to an order already sent (if it is not paid or being made yet). */
  async function startAdding(orderId) {
    if (state.addTo && state.addTo.id === orderId) return;   /* already adding to it (kept on this device) */
    var r = null;
    for (var attempt = 0; attempt < 3 && !(r && !r.error); attempt++) {
      try { r = await sb.rpc('order_cart', { p_order_id: orderId }); } catch (err) { r = null; }
      if (!(r && !r.error)) await wait(800 * (attempt + 1));
    }
    var c = r && r.data && r.data[0];
    if (!c || !c.can_add) {
      note('photo-msg', c ? 'Order ' + c.order_no + ' is already paid or being made, so new photos go in a new order.' : 'That order could not be opened, so new photos go in a new order.', 'bad');
      return;
    }
    state.addTo = { id: orderId, no: c.order_no, have: c.magnets, name: c.guest_name, stamp: Date.now().toString(36) };
    state.orderId = orderId;
    state.items.forEach(function (x) { x.uploaded = null; });   /* photos already in the cart join this order */
    $('guest-name').value = c.guest_name;
    saveDraft();
  }

  /* ---------- staff: add photos to an order already made, printed or not ----------
     The photos go straight onto the order (staff may do that in the database rules), and an order that was finished
     goes back under To print. Safe to run again after a dropped connection: a photo already on the order is skipped. */
  function within(v, lo, hi, or) { v = Number(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or; }
  async function staffAdd(photos) {
    var id = state.orderId, a = state.addTo;
    var put = await sb.from('order_photos').upsert(photos.map(function (x) {
      return { order_id: id, path: x.path, qty: x.qty, crop_zoom: within(x.zoom, 1, 4, 1), crop_x: within(x.cx, 0, 1, 0.5), crop_y: within(x.cy, 0, 1, 0.5),
        crop_fit: !!x.fit, fit_zoom: within(x.fit_zoom, 1, 4, 1), fit_x: within(x.fit_x, 0, 1, 0.5), fit_y: within(x.fit_y, 0, 1, 0.5),
        ov_scale: x.ov_scale == null ? null : within(x.ov_scale, 0.1, 2, null), ov_x: x.ov_x == null ? null : within(x.ov_x, -0.5, 1.5, null), ov_y: x.ov_y == null ? null : within(x.ov_y, -0.5, 1.5, null),
        ov_off: !!x.ov_off };
    }), { onConflict: 'path', ignoreDuplicates: true });
    if (put.error) return { error: put.error.code === '23503' ? { message: 'ORDER_GONE' } : put.error };
    var o = await sb.from('orders').update({ status: 'new', ready_at: null }).eq('id', id).select('order_no, order_photos(qty)').maybeSingle();
    if (o.error) return { error: o.error };
    if (!o.data) return { error: { message: 'ORDER_GONE' } };
    return { data: [{ order_no: o.data.order_no || a.no, magnets: (o.data.order_photos || []).reduce(function (n, p) { return n + p.qty; }, 0) }] };
  }
  /* true when the order is open for adding; otherwise the page says why and stops, never quietly making a new order */
  async function startStaffAdd(ev) {
    var r = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      r = await sb.from('orders').select('id, order_no, guest_name, order_photos(qty, printed_at)').eq('id', STAFF_ADD).eq('event_id', ev.id).maybeSingle();
      if (!r.error) break;
      await wait(800 * (attempt + 1));
    }
    if (r.error || !r.data) {
      closed(r.error ? 'The order could not be opened' : 'Order not found', r.error ? 'Check the connection, then reload this page.' : 'It may have been removed. Go back to the staff page to check.');
      return false;
    }
    var o = r.data, keep = state.addTo && state.addTo.id === STAFF_ADD ? state.addTo.stamp : null;
    state.addTo = { id: STAFF_ADD, no: o.order_no, name: o.guest_name, stamp: keep || Date.now().toString(36),
      have: o.order_photos.reduce(function (n, p) { return n + p.qty; }, 0), printed: o.order_photos.some(function (p) { return p.printed_at; }) };
    state.orderId = STAFF_ADD;
    $('guest-name').value = o.guest_name;
    document.title = 'Add to order ' + o.order_no + ' | ' + ev.name;
    $('event-name').textContent = 'Add photos: ' + ev.name;
    $('welcome').textContent = '';
    $('addto-cancel').textContent = 'Cancel';
    return true;
  }

  async function startStaff() {
    document.body.classList.add('staffmode');
    var who = await sb.auth.getSession().catch(function () { return null; });
    if (!who || !who.data || !who.data.session) {
      closed('Sign in first', 'Open the staff page in this browser and sign in, then press Add an order yourself again.');
      $('event-name').textContent = 'Sona Magnets staff';
      return;
    }
    var r = await sb.from('events').select('*').eq('slug', slug).maybeSingle();
    if (r.error || !r.data) { closed('Event not found', 'Go back to the staff page and open the event again.'); return; }
    var ev = r.data;
    /* no prices, no payment, no per-order limit for our own orders */
    ev.show_prices = false; ev.pay_online = false; ev.max_magnets = 500; ev.ask_contact = false;
    loadPrintLibs().catch(function () {});
    state.event = ev;
    document.title = 'Staff order | ' + ev.name;
    $('event-name').textContent = 'Staff order: ' + ev.name;
    $('welcome').textContent = 'Your own order. No payment and no limit. When you add it, it goes straight to the print queue for this event.';
    $('name-title').textContent = 'Name for this order';
    $('guest-name').placeholder = 'For example: Sona samples or Taylor (texted photos)';
    $('guest-name').setAttribute('autocomplete', 'off');
    $('help-line').textContent = '';
    var back = el('a', 'btn small', 'Back to the staff page'); back.href = '/admin?event=' + encodeURIComponent(ev.slug);
    $('again').parentNode.insertBefore(back, $('again').nextSibling);
    $('again').textContent = 'Make another order';
    if (ev.overlay_path) {
      var pic = await C.loadOverlayImage(C.overlayUrl(ev.overlay_path));
      if (pic) state.overlay = { img: pic.img, iw: pic.iw, ih: pic.ih, scale: Number(ev.overlay_scale) || 1, cx: ev.overlay_x == null ? 0.5 : Number(ev.overlay_x), cy: ev.overlay_y == null ? 0.5 : Number(ev.overlay_y) };
    }
    await draftRestore();
    if (STAFF_ADD && !(await startStaffAdd(ev))) return;
    renderPhotos();
    show('view-photos');
  }
})();
