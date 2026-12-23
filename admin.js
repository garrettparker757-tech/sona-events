/* Staff page: sign in, manage events, show the QR code, watch the queue, make print sheets. */
(function () {
  'use strict';
  var CFG = window.SONA, Sheet = window.SonaSheet, C = window.SonaCommon, T = Sheet.template(CFG.template);
  var $ = function (id) { return document.getElementById(id); };
  var VIEWS = ['view-loading', 'view-login', 'view-denied', 'view-events', 'view-event'];
  var state = {
    events: [], event: null, orders: [], sig: '', timer: null, blobs: new Map(), pending: null, busy: false,
    known: null, wasHeld: {}, open: {}, fresh: {}, unseen: 0, filter: 'todo', query: '', sound: false, audio: null, pics: new Map(), fixing: null,
    kind: 'market', overlay: null, loadSeq: 0, channel: null, kick: null
  };
  var sb = null;
  /* Each phone or computer gets its own id, so two devices never put the same magnets on two sheets. */
  var DEVICE = (function () {
    var id = null;
    try { id = localStorage.getItem('sona-device'); } catch (err) {}
    if (!id || id.length < 8) { id = 'dev-' + C.uuid(); try { localStorage.setItem('sona-device', id); } catch (err) {} }
    return id.slice(0, 64);
  })();
  /* What kind of device this is, printed small on each sheet so a sheet that came out wrong can be traced.
     An iPad reports itself as a Mac, so a Mac with a touch screen is an iPad. */
  var DEVICE_KIND = (function () {
    var ua = navigator.userAgent || '';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/Android/.test(ua)) return 'Android';
    return /Mac/.test(ua) ? 'Mac' : 'computer';
  })();
  var DRAW = (window.SONA && window.SONA.draw) || 1, DRAW_SAME = (window.SONA && window.SONA.drawSame) || DRAW;
  /* a saved sheet drawn the way magnets are drawn today (its version is in the file name) */
  function drawnNow(path) { var m = /-d(\d+)-/.exec(path || ''); return !!m && Number(m[1]) >= DRAW_SAME; }
  var HOLD_MS = 5 * 60 * 1000;
  var TITLE = 'Sona Events staff';

  function show(view) {
    VIEWS.forEach(function (id) { $(id).hidden = id !== view; });
    $('back').hidden = view !== 'view-event';
    $('signout').hidden = view === 'view-login' || view === 'view-loading';
    if (view !== 'view-event') { $('page-title').textContent = 'Events'; stopPolling(); clearNew(); }
  }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function note(id, text, kind) { var n = $(id); n.textContent = text || ''; n.className = 'note' + (kind ? ' ' + kind : ''); }
  function guestUrl(ev) { return location.origin + '/e/' + ev.slug; }
  /* a photo booth where each guest sends one photo: the signs say 1 magnet per person */
  function onePer(ev) { return !!(ev && ev.booth && ev.max_magnets === 1); }
  function signUrl(ev) {
    return '/sign.html?sign=qr&slug=' + encodeURIComponent(ev.slug) + '&name=' + encodeURIComponent(ev.name) + (ev.kind === 'private' ? '&kind=private' : '') + (onePer(ev) ? '&one=1' : '');
  }
  /* Database times carry more decimals than some phone browsers accept. */
  function when(s) { var t = Date.parse(String(s || '').replace(/(\.\d{3})\d+/, '$1')); return isNaN(t) ? 0 : t; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  /* ---------- sign-in ---------- */
  function signedOut(message) {
    state.event = null; discardPending();
    show('view-login');
    note('login-msg', message || '', message ? 'bad' : '');
  }
  /* True when an error means the sign-in has expired; sends staff back to the sign-in form. */
  function lostSession(error) {
    if (!error) return false;
    var m = String(error.message || '') + ' ' + String(error.code || '');
    if (error.status === 401 || /JWT|PGRST301|PGRST303|not authenticated|invalid.*token/i.test(m)) {
      /* A sign-in pass runs out every hour and is renewed quietly. Only when it truly cannot be renewed
         is this device sent back to the sign-in form, and only this device. */
      if (!auth.dead) return false;
      sb.auth.signOut({ scope: 'local' }).catch(function () {});
      signedOut('You were signed out. Please sign in again.');
      return true;
    }
    return false;
  }
  /* ---------- staying signed in ---------- */
  var auth = { dead: false, renewing: null };
  function renewPass() {
    if (!auth.renewing) {
      auth.renewing = sb.auth.refreshSession().then(function (r) {
        auth.renewing = null;
        var session = r && r.data && r.data.session;
        if (session) { auth.dead = false; return session.access_token; }
        var e = (r && r.error) || {}, offline = e.name === 'AuthRetryableFetchError' || e.status === 0 || e.status >= 500 || /fetch|network/i.test(String(e.message || ''));
        if (!offline) auth.dead = true;
        return null;
      }, function () { auth.renewing = null; return null; });
    }
    return auth.renewing;
  }
  /* If the server says the pass has run out, renew it and send the same request again, so nobody notices. */
  function staffFetch(input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    function again(res) {
      return renewPass().then(function (token) {
        if (!token) return res;
        var headers = new Headers((init && init.headers) || {});
        headers.set('Authorization', 'Bearer ' + token);
        return fetch(input, Object.assign({}, init, { headers: headers }));
      });
    }
    return fetch(input, init).then(function (res) {
      if (!sb || /\/auth\/v1\//.test(url)) return res;
      if (res.status === 401) return again(res);
      if ((res.status === 400 || res.status === 403) && /\/storage\/v1\//.test(url)) {
        return res.clone().text().then(function (t) { return /jwt|expired/i.test(t) ? again(res) : res; }, function () { return res; });
      }
      return res;
    });
  }
  /* Renew a little early, and straight away when the phone wakes up or the tab comes back. */
  function keepSignedIn() {
    if (!sb || !$('view-login').hidden) return;
    sb.auth.getSession().then(function (r) {
      var session = r && r.data && r.data.session;
      if (session && session.expires_at && session.expires_at * 1000 - Date.now() < 10 * 60 * 1000) renewPass();
    }, function () {});
  }
  setInterval(keepSignedIn, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) keepSignedIn(); });
  async function route(session) {
    if (!session) { show('view-login'); return; }
    var res = await sb.from('staff').select('email').limit(1);
    if (lostSession(res.error)) return;
    if (res.error) { show('view-login'); note('login-msg', 'Could not reach the server. Check the connection and reload.', 'bad'); return; }
    if (!res.data || !res.data.length) {
      $('denied-msg').textContent = 'You are signed in as ' + (session.user.email || 'this account') + ', which has not been added to the Sona Events staff list.';
      show('view-denied');
      return;
    }
    await loadEvents();
    /* back from Add photos: straight into the event it was for */
    var want = new URLSearchParams(location.search).get('event'), hit = want && (state.events || []).filter(function (ev) { return ev.slug === want; })[0];
    if (want) { try { history.replaceState(null, '', location.pathname); } catch (err) {} }
    if (hit) { openEvent(hit); return; }
    show('view-events');
  }
  $('login-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var btn = $('login-btn'); btn.disabled = true; note('login-msg', 'Signing in.');
    var res = await sb.auth.signInWithPassword({ email: $('login-email').value.trim(), password: $('login-password').value });
    btn.disabled = false;
    if (res.error) { note('login-msg', 'That email and password did not match. Check them and try again.', 'bad'); return; }
    note('login-msg', '');
    $('login-password').value = '';
    auth.dead = false;
    route(res.data.session);
  });
  $('signout').addEventListener('click', async function () { stopPolling(); await sb.auth.signOut({ scope: 'local' }).catch(function () {}); signedOut(''); });
  $('back').addEventListener('click', async function () { discardPending(); state.event = null; await loadEvents(); show('view-events'); });

  /* ---------- deleting an event's photos and orders ---------- */
  /* Print sheets saved for opening on a phone. olderThan 0 removes all of them. */
  async function clearSheets(eventId, olderThan) {
    for (var round = 0; round < 20; round++) {
      var list = await sb.storage.from('sheets').list(eventId, { limit: 100 });
      if (list.error) throw list.error;
      var old = (list.data || []).filter(function (f) { return f.name && f.id && (!olderThan || Date.now() - when(f.created_at) > olderThan); });
      if (!old.length) return;
      var del = await sb.storage.from('sheets').remove(old.map(function (f) { return eventId + '/' + f.name; }));
      if (del.error) throw del.error;
      if ((list.data || []).length < 100) return;
    }
  }
  async function purgeEvent(ev, say) {
    say('Closing the event.');
    var closed = await sb.from('events').update({ status: 'closed' }).eq('id', ev.id).select().single();
    if (closed.error) throw closed.error;
    var removed = 0;
    for (var round = 0; round < 200; round++) {
      var list = await sb.rpc('event_upload_paths', { p_event_id: ev.id });
      if (list.error) throw list.error;
      var paths = list.data || [];
      if (!paths.length) break;
      for (var i = 0; i < paths.length; i += 100) {
        var del = await sb.storage.from('uploads').remove(paths.slice(i, i + 100));
        if (del.error) throw del.error;
        removed += Math.min(100, paths.length - i);
        say('Deleted ' + plural(removed, 'photo') + ' so far.');
      }
    }
    var left = await sb.rpc('event_upload_paths', { p_event_id: ev.id });
    if (left.error || (left.data || []).length) throw new Error('PHOTOS_LEFT');
    /* the saved print sheets have the photos on them too */
    await clearSheets(ev.id, 0);
    var gone = await sb.from('orders').delete().eq('event_id', ev.id);
    if (gone.error) throw gone.error;
    return { removed: removed, event: closed.data };
  }
  async function removeEvent(ev, say) {
    var out = await purgeEvent(ev, say);
    say('Removing the event.');
    var files = await sb.storage.from('overlays').list(ev.id, { limit: 100 });
    if (!files.error && files.data && files.data.length) {
      await sb.storage.from('overlays').remove(files.data.map(function (f) { return ev.id + '/' + f.name; }));
    }
    var del = await sb.from('events').delete().eq('id', ev.id);
    if (del.error) throw del.error;
    return out;
  }
  var STOPPED = 'Something stopped partway through. Nothing was deleted that should have been kept. Press the button again to finish.';

  /* ---------- events list ---------- */
  function slugify(name) {
    var base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '') || 'event';
    var tail = '', chars = 'abcdefghjkmnpqrstuvwxyz23456789', r = new Uint8Array(4);
    crypto.getRandomValues(r);
    for (var i = 0; i < 4; i++) tail += chars[r[i] % chars.length];
    return base + '-' + tail;
  }
  async function loadEvents() {
    if (!squareState) checkSquare();
    loadStaff();
    var res = await sb.from('events').select('*').order('created_at', { ascending: false });
    if (lostSession(res.error)) return;
    if (res.error) { note('events-msg', 'Could not load events. Reload the page.', 'bad'); return; }
    state.events = res.data;
    renderEvents();
  }
  function kindOf(ev) { return ev.kind === 'private' ? 'private' : 'market'; }
  function priced() { return !state.event || state.event.show_prices !== false; }
  function renderEvents() {
    var special = state.kind === 'private';
    var count = { market: 0, 'private': 0 };
    state.events.forEach(function (ev) { count[kindOf(ev)]++; });
    Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-kind]'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.kind === state.kind));
      b.textContent = (b.dataset.kind === 'private' ? 'Special events' : 'Markets') + ' (' + count[b.dataset.kind] + ')';
    });
    $('new-title').textContent = special ? 'New special event' : 'New market';
    $('new-note').hidden = !special;
    $('list-title').textContent = special ? 'Your special events' : 'Your markets';
    $('ev-name').placeholder = special ? 'Taylor and Jordan wedding' : 'South of the James Market';
    $('ev-welcome').placeholder = special ? 'Pick up your magnets before the end of the event.' : 'Made in 10-15 minutes while you shop around.';
    var ul = $('events'); ul.replaceChildren();
    var mine = state.events.filter(function (ev) { return kindOf(ev) === state.kind; });
    mine.forEach(function (ev) {
      var li = el('li', 'card soft');
      var left = el('div');
      left.appendChild(el('h3', null, ev.name));
      left.appendChild(el('p', 'note', 'Created ' + new Date(when(ev.created_at)).toLocaleDateString() + ', up to ' + ev.max_magnets + ' magnets per order' + (ev.overlay_path ? ', with an overlay' : '')));
      li.appendChild(left);
      var right = el('div', 'row');
      right.appendChild(el('span', 'chip ' + ev.status, cap(ev.status)));
      var open = el('button', 'btn small primary', 'Open'); open.type = 'button';
      open.addEventListener('click', function () { openEvent(ev); });
      right.appendChild(open);
      var remove = el('button', 'btn small', 'Remove'); remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove event ' + ev.name);
      right.appendChild(remove);
      li.appendChild(right);

      var confirm = el('div', 'confirm'); confirm.hidden = true;
      var msg = el('span', null, 'Remove "' + ev.name + '" with all of its orders and photos? This cannot be undone.');
      var yes = el('button', 'btn small', 'Yes, remove it'); yes.type = 'button';
      var no = el('button', 'btn small', 'Keep it'); no.type = 'button';
      confirm.appendChild(msg); confirm.appendChild(yes); confirm.appendChild(no);
      li.appendChild(confirm);
      remove.addEventListener('click', function () { confirm.hidden = false; remove.hidden = true; });
      no.addEventListener('click', function () { confirm.hidden = true; remove.hidden = false; });
      yes.addEventListener('click', async function () {
        if (state.busy) return;
        state.busy = true; yes.disabled = true; no.disabled = true;
        try {
          await removeEvent(ev, function (t) { msg.textContent = t; });
          state.busy = false;
          await loadEvents();
          note('events-msg', '"' + ev.name + '" was removed.', 'good');
        } catch (err) {
          state.busy = false; yes.disabled = false; no.disabled = false;
          if (!lostSession(err)) msg.textContent = STOPPED;
        }
      });
      ul.appendChild(li);
    });
    note('events-msg', mine.length ? '' : special ? 'No special events yet. Create one on the left, then import its overlay.' : 'No markets yet. Create your first one on the left.');
  }
  Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-kind]'), function (b) {
    b.addEventListener('click', function () { state.kind = b.dataset.kind; note('event-msg', ''); renderEvents(); });
  });
  $('event-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var name = $('ev-name').value.trim(), max = parseInt($('ev-max').value, 10);
    if (!name) { note('event-msg', 'Give the event a name.', 'bad'); return; }
    if (!(max >= 1 && max <= 100)) { note('event-msg', 'Magnets per order must be between 1 and 100.', 'bad'); return; }
    var btn = $('event-btn'); btn.disabled = true; note('event-msg', 'Creating the event.');
    var res = await sb.from('events').insert({ name: name, slug: slugify(name), max_magnets: max, welcome: $('ev-welcome').value.trim(), ask_contact: $('ev-contact').checked, kind: state.kind, show_prices: state.kind !== 'private', pay_online: state.kind !== 'private' }).select().single();
    btn.disabled = false;
    if (lostSession(res.error)) return;
    if (res.error) { note('event-msg', 'The event could not be created. Try again.', 'bad'); return; }
    note('event-msg', '');
    $('ev-name').value = ''; $('ev-welcome').value = '';
    openEvent(res.data);
  });

  /* ---------- one event ---------- */
  /* ---------- Square connection ---------- */
  var squareState = null;
  function squareLine() {
    var q = squareState;
    if (!q) return 'Checking the Square connection.';
    if (q.connected) return 'Connected to Square (' + q.location + ')' + (q.sandbox ? ', test mode' : '') + '.' +
      (q.webhook ? '' : ' Payments mark themselves paid when guests come back to the page; finish the webhook step so it also works when they do not.');
    return q.reason === 'bad_token' ? 'Square refused the access token. Check it was copied in full, from Production.'
      : 'Not connected to Square yet. Until it is, guests on online-pay events are told to pay at the table.';
  }
  async function checkSquare() {
    try { var r = await sb.functions.invoke('square', { body: { action: 'check' } }); squareState = r.data || { connected: false }; }
    catch (err) { squareState = { connected: false }; }
    $('square-status').textContent = squareLine();
    $('square-status').className = 'note' + (squareState.connected ? ' good' : '');
    if (state.event && !$('set-online').disabled) $('set-online-note').textContent = squareLine();
  }

  function renderEventInfo() {
    var ev = state.event;
    $('page-title').textContent = ev.name;
    $('sign-name').textContent = ev.name;
    $('sign-qr').href = signUrl(ev);
    renderPrintWith();
    /* staff's own order: same photo tools, no payment, no limit, any event status */
    $('own-order').href = $('add-order').href = '/admin/order/' + encodeURIComponent(ev.slug) + '?staff=1';
    /* the home screen app opens new tabs in a separate browser that is not signed in, so stay in the app */
    [$('own-order'), $('add-order')].forEach(function (a) { if (asApp()) a.removeAttribute('target'); else { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener'); } });
    applyLayout();
    renderLast();
    $('history').open = false; $('history-list').replaceChildren(); note('history-msg', '');
    /* the "How it works" sign matches how this event takes payment */
    $('sign-how').href = '/sign.html?sign=how' + (ev.free || kindOf(ev) === 'private' ? '&pay=free' : ev.pay_online && ev.show_prices !== false ? '' : '&pay=table') + (ev.booth ? '&booth=1' : '') + (onePer(ev) ? '&one=1' : '') + (ev.kind === 'private' ? '&kind=private' : '');
    $('set-name').value = ev.name; $('set-max').value = ev.max_magnets; $('set-planned').value = ev.planned || ''; $('set-perphone').value = ev.per_phone || 1;
    $('set-welcome').value = ev.welcome || ''; $('set-contact').checked = !!ev.ask_contact;
    $('set-free').checked = !!ev.free;
    $('set-booth').checked = !!ev.booth; boothNote();
    $('set-home').checked = isHome(ev);
    $('set-ovlock').checked = ev.overlay_locked !== false;
    $('set-prices').checked = ev.show_prices !== false;
    $('set-online').checked = !!ev.pay_online;
    $('set-tips').checked = ev.tips !== false;
    payControls();
    var special = kindOf(ev) === 'private';
    Array.prototype.forEach.call(document.querySelectorAll('#view-event .market-only'), function (b) { b.hidden = special; });
    /* a photo booth at a special event still wants its "How it works" sign */
    if (special && ev.booth) $('sign-how').hidden = false;
    $('st-unpaid').parentNode.hidden = !priced(); $('st-collected').parentNode.hidden = !priced();
  }
  /* Photo booth events: everyone snaps one photo in the app, so staff deal with many one-magnet orders at once. */
  function isBooth() { return !!(state.event && state.event.booth); }
  /* Home orders: only staff add orders, so there is no QR code, no payment and nobody waiting at a table. */
  function isHome(ev) { ev = ev || state.event; return !!(ev && ev.home); }
  /* Ready, Picked up and the money counts only earn their place where customers pay. */
  function takesMoney() { return !!state.event && priced() && !state.event.free && !isHome(); }
  /* Every event gets the simple staff layout: add and print first, two tabs (To print, Printed), one button per order.
     Each device can switch back to the old layout with the button under the orders. */
  function simpleOn() {
    var old = false;
    try { old = localStorage.getItem('sona-staff-layout') === 'old'; } catch (err) {}
    return !!state.event && !old;
  }
  /* "This event is still a draft" with its Go live button: at the very top in the simple layout, where it cannot be
     missed on a phone, and in the QR card in the old one. Home orders never go live. */
  function placeNotLive() {
    var ev = state.event, box = $('not-live'), simple = simpleOn(), top = $('top-tools');
    if (!ev) return;
    box.hidden = ev.status === 'live' || (simple && isHome());
    if (simple && box.parentNode !== top) top.insertBefore(box, top.firstChild);
    if (!simple && box.parentNode === top) $('status-note').parentNode.insertBefore(box, $('status-note'));
  }
  function applyLayout() {
    var simple = simpleOn(), foot = $('simple-foot'), home = isHome(), cls = $('view-event').classList;
    cls.toggle('simple', simple); cls.toggle('home', simple && home); cls.toggle('money', simple && takesMoney());
    foot.hidden = false; $('top-tools').hidden = !simple;
    $('layout-toggle').textContent = simple ? 'Use the old layout' : 'Use the simple layout';
    $('go-setup').hidden = !simple; $('go-setup').textContent = home ? 'Setup' : 'Setup and signs';
    $('show-qr').hidden = home;
    $('sign-title').textContent = simple && home ? 'Setup' : 'Guest QR code';
    $('sound-toggle').hidden = simple && home;   /* staff add these orders themselves: nothing to ring for */
    placeNotLive(); placePrintWith();
    /* the sound and screen switches are set once, so in the simple layout they sit under the orders */
    var place = simple ? foot : $('orders-tools'), before = simple ? foot.firstChild : $('queue-msg');
    [$('sound-toggle'), $('awake-toggle')].forEach(function (b) { if (b.parentNode !== place) place.insertBefore(b, before); });
    /* one claimed count, not two: in the simple layout Reset sits under the big count above the orders */
    var tools = $('plan-tools'), line = $('claimed-line');
    if (simple && tools.previousElementSibling !== line) line.parentNode.insertBefore(tools, line.nextSibling);
    if (!simple && tools.parentNode !== $('plan')) $('plan').appendChild(tools);
    renderSound();
    if (simple && state.filter === 'all' && !takesMoney()) { state.filter = 'todo'; renderFilter(); }
  }
  function boothNote() {
    var on = $('set-booth').checked, max = parseInt($('set-max').value, 10);
    $('set-booth-note').hidden = !on;
    $('set-perphone-wrap').hidden = !on; $('set-perphone-note').hidden = !on;
    $('set-booth-note').textContent = max === 1 ? 'Each guest adds one photo and says how many people are in it (up to 10), so everyone in the photo gets a magnet.'
      : 'Guests can add up to ' + (max || 'the allowed number of') + ' photos. One magnet each? Set "Magnets allowed per order" to 1.';
  }
  $('set-booth').addEventListener('change', boothNote);
  $('set-max').addEventListener('input', boothNote);
  /* the payment boxes follow the Free and prices boxes as they are ticked, before saving */
  function payControls() {
    var free = $('set-free').checked, prices = !free && $('set-prices').checked;
    if (free) { $('set-prices').checked = false; $('set-online').checked = false; }
    $('set-prices').disabled = free;
    $('set-online').disabled = !prices;
    $('set-tips').disabled = !prices || !$('set-online').checked;
    $('set-online-note').textContent = free ? 'Free event: guests see that the magnets are free, and nobody is asked to pay.'
      : !prices ? 'Online payment needs prices shown to guests.' : squareLine();
  }
  $('set-free').addEventListener('change', function () { if (!this.checked) $('set-prices').checked = true; });
  ['set-free', 'set-prices', 'set-online'].forEach(function (id) { $(id).addEventListener('change', payControls); });
  function renderStatus() {
    var ev = state.event;
    $('status-chip').textContent = cap(ev.status); $('status-chip').className = 'chip ' + ev.status;
    Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-status]'), function (b) { b.setAttribute('aria-pressed', String(b.dataset.status === ev.status)); });
    var live = ev.status === 'live';
    placeNotLive();
    $('not-live-text').textContent = ev.status === 'draft'
      ? 'This event is still a draft. Guests who scan the code cannot order yet.'
      : 'This event is closed. Guests who scan the code see that orders are closed.';
    $('go-live').textContent = ev.status === 'draft' ? 'Go live now' : 'Reopen for orders';
    note('status-note', live ? 'Live: guests can order now.' : '');
  }
  async function setStatus(status) {
    var ev = state.event; if (!ev || ev.status === status) return;
    var res = await sb.from('events').update({ status: status }).eq('id', ev.id).select().single();
    if (lostSession(res.error)) return;
    if (res.error) { note('status-note', 'The status did not change. Try again.', 'bad'); return; }
    state.event = res.data; renderStatus();
  }
  function openEvent(ev) {
    state.event = ev; state.orders = []; state.partner = null; state.sig = ''; state.known = null; state.fresh = {};
    state.filter = 'todo'; state.query = ''; $('order-search').value = ''; renderFilter(); clearNew();
    var url = guestUrl(ev);
    $('guest-link').textContent = url;
    $('open-link').href = url;
    var qr = $('qr'); qr.replaceChildren();
    if (window.QRCode) new window.QRCode(qr, { text: url, width: 440, height: 440, correctLevel: window.QRCode.CorrectLevel.M });
    else qr.textContent = 'The QR code could not load. Reload the page.';
    clearSheets(ev.id, 14 * 24 * 3600 * 1000).catch(function () {});
    renderEventInfo(); renderStatus();
    $('overlay-fold').open = kindOf(ev) === 'private';
    printLog = []; loadPrintLog();
    resetLift();
    loadOverlay(ev);
    purgeReset(); note('purge-msg', ''); note('settings-msg', '');
    $('orders').replaceChildren(); $('orders-empty').textContent = '';
    note('print-msg', ''); note('queue-msg', 'Loading orders.');
    show('view-event');
    $('page-title').textContent = ev.name;
    loadOrders();
    stopPolling();
    startPolling();
  }
  /* Two ways of staying in step with the other devices: the server tells this page the moment
     something changes, and the page also re-checks by itself every few seconds in case that is missed. */
  function startPolling() {
    var ev = state.event; if (!ev) return;
    if (!state.timer) state.timer = setInterval(function () { if (!document.hidden) loadOrders(); }, 4000);
    if (state.channel || !sb.channel) return;
    try {
      var kick = function () { clearTimeout(state.kick); state.kick = setTimeout(loadOrders, 250); };
      state.channel = sb.channel('event-' + ev.id)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: 'event_id=eq.' + ev.id }, kick)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'order_photos' }, kick)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'events', filter: 'id=eq.' + ev.id }, kick)
        .subscribe();
    } catch (err) { state.channel = null; }
  }
  function stopPolling() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    clearTimeout(state.kick);
    if (state.channel) { try { sb.removeChannel(state.channel); } catch (err) {} state.channel = null; }
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && state.event) loadOrders(); });
  Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-status]'), function (b) {
    b.addEventListener('click', function () { setStatus(b.dataset.status); });
  });
  $('go-live').addEventListener('click', function () { setStatus('live'); });
  $('copy-link').addEventListener('click', async function () {
    try { await navigator.clipboard.writeText(guestUrl(state.event)); this.textContent = 'Copied'; }
    catch (err) { this.textContent = 'Copy failed'; }
    var b = this; setTimeout(function () { b.textContent = 'Copy link'; }, 1500);
  });
  $('settings-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var ev = state.event; if (!ev) return;
    var name = $('set-name').value.trim(), max = parseInt($('set-max').value, 10);
    if (!name) { note('settings-msg', 'The event needs a name.', 'bad'); return; }
    if (!(max >= 1 && max <= 100)) { note('settings-msg', 'Magnets per order must be between 1 and 100.', 'bad'); return; }
    var btn = $('settings-btn'); btn.disabled = true;
    var free = $('set-free').checked;
    var planned = parseInt($('set-planned').value, 10);
    planned = planned >= 1 ? Math.min(planned, 100000) : null;
    var perPhone = Math.max(1, Math.min(10, parseInt($('set-perphone').value, 10) || 1));
    var res = await sb.from('events').update({ name: name, max_magnets: max, planned: planned, per_phone: perPhone, welcome: $('set-welcome').value.trim(), ask_contact: $('set-contact').checked, free: free, booth: $('set-booth').checked, home: $('set-home').checked, overlay_locked: $('set-ovlock').checked,
      show_prices: free ? false : $('set-prices').checked, pay_online: free ? false : $('set-online').checked, tips: $('set-tips').checked }).eq('id', ev.id).select().single();
    btn.disabled = false;
    if (lostSession(res.error)) return;
    if (res.error) { note('settings-msg', 'The settings did not save. Try again.', 'bad'); return; }
    state.event = res.data; renderEventInfo(); renderStatus(); renderOrders();
    note('settings-msg', 'Saved. The guest link and QR code stay the same.', 'good');
  });

  /* ---------- new-order alert ---------- */
  /* A cash-register "cha-ching": a quick mechanical "cha", then a bright bell "ching" rung twice.
     Made in the browser (no sound file to load), loud and high enough to cut through a busy market. */
  function playCash(ctx, t) {
    var out = ctx.createGain(); out.gain.value = 1.35;
    var comp = ctx.createDynamicsCompressor ? ctx.createDynamicsCompressor() : null;
    if (comp) {
      comp.threshold.value = -14; comp.knee.value = 6; comp.ratio.value = 8; comp.attack.value = 0.002; comp.release.value = 0.25;
      out.connect(comp); comp.connect(ctx.destination);
    } else out.connect(ctx.destination);
    /* the "cha": two short bursts of filtered noise, like the drawer and the lever */
    var len = Math.floor(ctx.sampleRate * 0.09), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    [[0, 2400, 0.8], [0.055, 4300, 1]].forEach(function (c) {
      var src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
      src.buffer = buf; bp.type = 'bandpass'; bp.frequency.value = c[1]; bp.Q.value = 1.1;
      g.gain.setValueAtTime(0.0001, t + c[0]);
      g.gain.exponentialRampToValueAtTime(c[2], t + c[0] + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + c[0] + 0.075);
      src.connect(bp); bp.connect(g); g.connect(out);
      src.start(t + c[0]); src.stop(t + c[0] + 0.09);
    });
    /* the "ching": a bell with metallic overtones */
    [[0.12, 1318.5, 1], [0.2, 1975.5, 0.85]].forEach(function (bell) {
      [[1, 0.42, 1.4], [2.0, 0.16, 0.9], [2.76, 0.22, 0.75], [4.07, 0.1, 0.45], [5.4, 0.07, 0.3]].forEach(function (p) {
        var o = ctx.createOscillator(), g = ctx.createGain(), at = t + bell[0];
        o.type = 'sine'; o.frequency.value = bell[1] * p[0];
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(p[1] * bell[2], at + 0.005);
        g.gain.exponentialRampToValueAtTime(0.0001, at + p[2]);
        o.connect(g); g.connect(out);
        o.start(at); o.stop(at + p[2] + 0.05);
      });
    });
  }
  window.SonaCashSound = playCash;   /* for testing */
  /* A reminder that sounds nothing like the cha-ching: three quick rising bell rings, played twice. */
  function playReminder(ctx, t) {
    var out = ctx.createGain(); out.gain.value = 1.2;
    var comp = ctx.createDynamicsCompressor ? ctx.createDynamicsCompressor() : null;
    if (comp) { comp.threshold.value = -14; comp.ratio.value = 8; comp.attack.value = 0.002; comp.release.value = 0.2; out.connect(comp); comp.connect(ctx.destination); }
    else out.connect(ctx.destination);
    [0, 0.62].forEach(function (rep) {
      [[0, 987.8], [0.14, 1318.5], [0.28, 1760]].forEach(function (n) {
        [[1, 0.45, 0.42], [2.76, 0.16, 0.25], [5.4, 0.06, 0.15]].forEach(function (p) {
          var o = ctx.createOscillator(), g = ctx.createGain(), at = t + rep + n[0];
          o.type = 'sine'; o.frequency.value = n[1] * p[0];
          g.gain.setValueAtTime(0.0001, at);
          g.gain.exponentialRampToValueAtTime(p[1], at + 0.006);
          g.gain.exponentialRampToValueAtTime(0.0001, at + p[2]);
          o.connect(g); g.connect(out); o.start(at); o.stop(at + p[2] + 0.05);
        });
      });
    });
  }
  window.SonaReminderSound = playReminder;   /* for testing */
  /* Photo booth, full sheet ready: a bright rising alarm, three times over, as loud as a phone will play it,
     and then a voice saying what it is. It has to carry across a room at a party. */
  function playSheetFull(ctx, t) {
    var out = ctx.createGain(); out.gain.value = 2.4;
    var comp = ctx.createDynamicsCompressor ? ctx.createDynamicsCompressor() : null;
    if (comp) { comp.threshold.value = -22; comp.knee.value = 4; comp.ratio.value = 16; comp.attack.value = 0.001; comp.release.value = 0.12; out.connect(comp); comp.connect(ctx.destination); }
    else { out.gain.value = 1; out.connect(ctx.destination); }
    [0, 0.95, 1.9].forEach(function (rep) {
      [[0, 1760, 0.2], [0.13, 2217.5, 0.2], [0.26, 2637, 0.2], [0.39, 3520, 0.5]].forEach(function (n) {
        [['triangle', 1, 0.9], ['sine', 2, 0.35], ['square', 1, 0.12]].forEach(function (p) {
          var o = ctx.createOscillator(), g = ctx.createGain(), at = t + rep + n[0];
          o.type = p[0]; o.frequency.value = n[1] * p[1];
          g.gain.setValueAtTime(0.0001, at);
          g.gain.exponentialRampToValueAtTime(p[2], at + 0.004);
          g.gain.exponentialRampToValueAtTime(0.0001, at + n[2]);
          o.connect(g); g.connect(out); o.start(at); o.stop(at + n[2] + 0.05);
        });
      });
    });
  }
  window.SonaSheetSound = playSheetFull;   /* for testing */
  function say(text) {
    try {
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
      var u = new SpeechSynthesisUtterance(text); u.volume = 1; u.rate = 0.95; u.lang = 'en-US';
      window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
    } catch (err) {}
  }
  function sheetAlarm() {
    if (!state.sound) return;
    buzz([400, 120, 400]);
    if (state.audio) { try { playSheetFull(state.audio, state.audio.currentTime + 0.02); } catch (err) {} }
  }
  function buzz(pattern) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (err) {} }   /* Android only; iPhones do not let web pages vibrate */
  function beep() {
    if (!state.sound) return;
    buzz([200, 100, 200]);
    if (!state.audio) return;
    try { playCash(state.audio, state.audio.currentTime + 0.02); } catch (err) {}
  }

  /* ---------- keep the screen on, so the phone does not lock and go quiet ---------- */
  var wake = { on: true, lock: null };
  try { wake.on = localStorage.getItem('sona-awake') !== '0'; } catch (err) {}
  function renderAwake() {
    var b = $('awake-toggle');
    b.hidden = !('wakeLock' in navigator);
    b.textContent = 'Keep screen on: ' + (wake.on ? 'on' : 'off');
    b.setAttribute('aria-pressed', String(wake.on));
  }
  async function keepAwake() {
    if (!wake.on || wake.lock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      var lock = await navigator.wakeLock.request('screen');
      wake.lock = lock;
      lock.addEventListener('release', function () { if (wake.lock === lock) wake.lock = null; });
    } catch (err) { wake.lock = null; }   /* some phones only allow it after a tap: the next tap tries again */
  }
  function letSleep() { var l = wake.lock; wake.lock = null; if (l) { try { l.release(); } catch (err) {} } }
  $('awake-toggle').addEventListener('click', function () {
    wake.on = !wake.on;
    try { localStorage.setItem('sona-awake', wake.on ? '1' : '0'); } catch (err) {}
    if (wake.on) keepAwake(); else letSleep();
    renderAwake();
  });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') keepAwake(); });
  document.addEventListener('click', function () { keepAwake(); });
  renderAwake();

  /* ---------- reminders: an order waiting 3 minutes or more to be printed ---------- */
  var REMIND_AFTER = 3 * 60000, REMIND_EVERY = 2 * 60000;
  state.lastRemind = 0;
  function waitStart(o) { return o.paid_at ? Math.max(when(o.paid_at), when(o.created_at)) : when(o.created_at); }
  function lateOrders() {
    var now = Date.now(), seen = {}, out = [];
    if (!state.event) return out;
    waitingRows().forEach(function (r) {
      if (isHome(r.ev)) return;   /* nobody is standing at a table for a home order */
      var o = r.order; if (seen[o.id]) return; seen[o.id] = true;
      var start = waitStart(o);
      if (start && now - start >= REMIND_AFTER) out.push({ order: o, ev: r.ev, mins: Math.floor((now - start) / 60000) });
    });
    return out.sort(function (a, b) { return b.mins - a.mins; });
  }
  /* Photo booth: one magnet per guest, and paper is saved by printing full sheets only. So the reminder
     speaks up when a sheet is full, and its button prints that sheet. Part sheets wait quietly;
     the last few at the end of the event are printed by hand from the Print card. */
  function boothLate() {
    var rows = waitingRows(), per = layout().per, n = tally(rows);
    if (!n || !tally(fullSheetRows(rows, per))) return '';
    return 'A full sheet is ready to print' + (n > per ? ': ' + n + ' magnets are waiting.' : ': ' + per + ' magnets, no empty spaces.');
  }
  /* Photo booth: when a sheet fills up, the Print card lights up and the alert sounds once. Nothing floats
     over the page or repeats: it stays highlighted, right where the Print button is, until it is printed. */
  function boothSheetReady(quiet) {
    var rows = waitingRows(), per = layout().per, full = Math.floor(tally(fullSheetRows(rows, per)) / per), n = tally(rows);
    var box = $('sheet-ready'), card = $('print-card');
    box.hidden = !full; card.classList.toggle('readytoprint', !!full);
    document.title = full ? (full === 1 ? 'Sheet ready' : full + ' sheets ready') + ' | ' + TITLE : document.title.indexOf('heet') > 0 && document.title.indexOf(' ready | ') > 0 ? TITLE : document.title;
    if (full) {
      $('sheet-ready-text').textContent = full === 1 ? 'Full sheet ready to print' : full + ' full sheets ready to print';
      var extra = n - full * per;
      $('sheet-ready-sub').textContent = extra > 0 ? plural(extra, 'more magnet') + ' waiting for the next sheet.' : 'Tap Print full sheets.';
      /* simple layout: say plainly what is full and what is still filling, so printing it or waiting is an easy call */
      if (simpleOn()) $('sheet-ready-sub').textContent = extra > 0 ? 'The next sheet has ' + extra + ' of ' + per + ' so far. Print it too, or let it fill up.' : 'Nothing else is waiting.';
    }
    /* one alert each time another sheet fills up */
    if (!quiet && full > (state.sheetsRung || 0)) sheetAlarm();
    state.sheetsRung = full;
  }
  function checkLate() {
    var bar = $('late-bar');
    var bench = isHome() && simpleOn();
    if (isBooth() || bench) {
      bar.hidden = true; bar.classList.remove('float', 'full'); state.lastRemind = 0;
      boothSheetReady(bench);   /* home orders: the green box, without the bell */
      return;
    } else {
      $('sheet-ready').hidden = true; $('print-card').classList.remove('readytoprint');
      bar.classList.remove('full');
      $('late-ok').textContent = 'On it';
      var late = lateOrders();
      if (!late.length) { bar.hidden = true; bar.classList.remove('float'); state.lastRemind = 0; return; }
      var tag = function (x) { return state.partner && x.ev && x.ev.id === state.partner.event.id ? shortName(state.partner.event) + ' ' : ''; };
      var first = late.slice(0, 3).map(function (x) { return tag(x) + '#' + x.order.order_no + ' ' + x.order.guest_name + ' (' + x.mins + ' min)'; }).join(', ');
      $('late-text').textContent = (late.length === 1 ? 'Waiting to be printed: ' : late.length + ' orders waiting to be printed: ') + first + (late.length > 3 ? ', and ' + (late.length - 3) + ' more' : '') + '.';
    }
    bar.hidden = false;
    /* a full sheet at a booth rings again every 45 seconds until it is printed */
    if (Date.now() - state.lastRemind >= (isBooth() ? 45000 : REMIND_EVERY)) {
      state.lastRemind = Date.now();
      /* old layout: float the reminder over the page. Simple layout: it stays above the orders, covering nothing */
      bar.classList.toggle('float', !simpleOn());
      if (isBooth()) sheetAlarm();
      else if (state.sound) {
        buzz([250, 120, 250, 120, 250]);
        if (state.audio) { try { playReminder(state.audio, state.audio.currentTime + 0.02); } catch (err) {} }
      }
    }
  }
  /* "On it" quiets the reminder for 2 minutes; the bar stays until the order is printed */
  $('late-ok').addEventListener('click', function () {
    state.lastRemind = Date.now();
    $('late-bar').classList.remove('float');
    var card = $('print-card');
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    /* photo booth: the reminder is for a full sheet, so its button prints it */
    if (isBooth()) makeSheets('full');
  });
  setInterval(function () { try { checkLate(); } catch (err) {} }, 15000);
  function armAudio() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!state.audio && AC) state.audio = new AC();
      if (state.audio && state.audio.state === 'suspended') state.audio.resume();
      /* iPhone: play even when the ring/silent switch is on silent */
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback';
    } catch (err) {}
    /* the voice on the full-sheet alarm has to be started once by a tap before phones let it speak on its own */
    try {
      if (!state.voiceReady && window.speechSynthesis && window.SpeechSynthesisUtterance) {
        var hush = new SpeechSynthesisUtterance(' '); hush.volume = 0; window.speechSynthesis.speak(hush); state.voiceReady = true;
      }
    } catch (err) {}
  }
  function renderSound() {
    $('sound-toggle').textContent = (isBooth() ? 'Sound when a sheet is full: ' : 'Sound for new orders: ') + (state.sound ? 'on' : 'off');
    $('sound-toggle').setAttribute('aria-pressed', String(state.sound));
  }
  $('sound-toggle').addEventListener('click', function () {
    state.sound = !state.sound;
    try { localStorage.setItem('sona-sound', state.sound ? '1' : '0'); } catch (err) {}
    renderSound();
    /* turning sound on plays the alert you will hear: the full-sheet alarm at a photo booth, the cha-ching elsewhere */
    if (state.sound) { armAudio(); if (isBooth()) sheetAlarm(); else beep(); }
  });
  try { state.sound = localStorage.getItem('sona-sound') === '1'; } catch (err) {}
  renderSound();
  /* Browsers only allow sound after a click, so wake the audio on the first click of each visit. */
  document.addEventListener('click', function () { if (state.sound) armAudio(); });
  function clearNew() {
    state.unseen = 0; $('new-bar').hidden = true; document.title = TITLE;
  }
  /* The cha-ching means money in and something to print: a new order that is ready to print,
     or an order that has just been paid. A new order still waiting for payment shows quietly. */
  function announce(newOrders, paidOrders) {
    paidOrders = paidOrders || [];
    if (isHome() && simpleOn()) return;   /* staff just added it themselves */
    var items = newOrders.map(function (o) {
      return { o: o, ready: !awaitingPay(o), text: awaitingPay(o) ? 'New order #' + o.order_no + ' for ' + o.guest_name + ', not paid yet' : 'New order: #' + o.order_no + ' for ' + o.guest_name };
    }).concat(paidOrders.map(function (o) {
      return { o: o, ready: true, text: 'Paid: #' + o.order_no + ' for ' + o.guest_name + ', ready to print' };
    }));
    if (!items.length) return;
    state.unseen += items.length;
    var last = items[items.length - 1];
    $('new-text').textContent = state.unseen === 1 ? last.text : state.unseen + ' updates. Latest: ' + last.text;
    $('new-bar').hidden = false;
    document.title = '(' + state.unseen + ') ' + (last.ready ? 'Ready to print' : 'New order') + ' | ' + TITLE;
    /* a booth gets dozens of single orders: the banner shows each one, and the bell rings when a sheet is full */
    if (items.some(function (x) { return x.ready; }) && !isBooth()) beep();
  }
  $('new-ok').addEventListener('click', function () { clearNew(); state.fresh = {}; renderOrders(); });
  /* the simple layout has no "Got it" bar: the count in the tab title clears at the next tap on the page */
  document.addEventListener('click', function () { if (state.unseen && state.event && simpleOn()) clearNew(); });

  /* ---------- queue ---------- */
  function byCreated(a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0; }
  /* The event itself can change on another device: closed, renamed, a new overlay, even removed. */
  async function syncEvent(row) {
    var old = state.event;
    if (!row) {
      if (state.busy) return false;
      stopPolling(); discardPending(true); state.event = null;
      await loadEvents(); show('view-events');
      note('events-msg', '"' + old.name + '" was removed on another device.');
      return false;
    }
    if (JSON.stringify(row) === JSON.stringify(old)) return true;
    state.event = row;
    if (old.status !== row.status) renderStatus();
    if (!$('settings-form').contains(document.activeElement)) renderEventInfo();
    if (old.show_prices !== row.show_prices || old.max_magnets !== row.max_magnets) state.sig = '';
    var moved = old.overlay_path !== row.overlay_path || Number(old.overlay_scale) !== Number(row.overlay_scale) ||
      Number(old.overlay_x) !== Number(row.overlay_x) || Number(old.overlay_y) !== Number(row.overlay_y);
    if (moved) { await loadOverlay(row); note('ov-msg', 'The overlay was changed on another device.'); }
    return true;
  }
  function heldElsewhere(p) {
    return !p.printed_at && p.claimed_at && p.claimed_by && p.claimed_by !== DEVICE && Date.now() - when(p.claimed_at) < HOLD_MS;
  }
  var ORDER_COLS = 'id, order_no, guest_name, contact, note, status, created_at, paid_at, paid_amount, pay_status, square_payment_id, staff_made, ready_at, tip_amount, order_photos(id, path, qty, printed_at, created_at, crop_zoom, crop_x, crop_y, crop_fit, fit_zoom, fit_x, fit_y, ov_scale, ov_x, ov_y, ov_off, claimed_at, claimed_by)';
  async function loadOrders() {
    var ev = state.event; if (!ev) return;
    var seq = ++state.loadSeq;
    var both = await Promise.all([
      sb.from('orders').select(ORDER_COLS).eq('event_id', ev.id).order('order_no', { ascending: true }),
      sb.from('events').select('*').eq('id', ev.id).maybeSingle()
    ]);
    var res = both[0], evRes = both[1];
    if (seq !== state.loadSeq || !state.event || state.event.id !== ev.id) return;
    if (lostSession(res.error)) return;
    if (res.error) { note('queue-msg', 'No connection. Trying again.', 'bad'); return; }
    if (!evRes.error && !(await syncEvent(evRes.data))) return;
    if (seq !== state.loadSeq || !state.event) return;
    res.data.forEach(function (o) { o.order_photos.sort(byCreated); });
    if (state.known) {
      var fresh = res.data.filter(function (o) { return !state.known[o.id]; });
      /* held for payment last time, paid now (not staff printing it anyway): money in, ready to print */
      var paidNow = res.data.filter(function (o) { return state.known[o.id] && state.wasHeld[o.id] && o.paid_at && !awaitingPay(o) && o.status === 'new'; });
      if (fresh.length || paidNow.length) { fresh.concat(paidNow).forEach(function (o) { state.fresh[o.id] = true; }); announce(fresh, paidNow); }
    }
    state.known = {}; state.wasHeld = {};
    res.data.forEach(function (o) { state.known[o.id] = true; if (awaitingPay(o)) state.wasHeld[o.id] = true; });
    await loadPartner();
    if (seq !== state.loadSeq || !state.event) return;
    var sig = JSON.stringify(res.data) + (state.partner ? JSON.stringify(state.partner.orders) + state.partner.event.name : '');
    state.orders = res.data;
    checkPending();
    /* a hold on another device runs out with time, so redraw while any is showing */
    var holds = res.data.some(function (o) { return o.order_photos.some(function (p) { return !p.printed_at && p.claimed_at && p.claimed_by !== DEVICE; }); });
    if (sig !== state.sig || holds) { state.sig = sig; renderOrders(); }
    /* something printed on another device changes what Reprint last sheet should offer */
    if (sig !== state.lastSig) { state.lastSig = sig; renderLast(); }
    /* a message about something staff just did stays up for a few seconds */
    if (!(state.sayUntil > Date.now())) note('queue-msg', 'In step with your other devices.');
  }
  function tell(text, kind) { state.sayUntil = Date.now() + 8000; note('queue-msg', text, kind); }
  /* ---------- two events sharing print sheets ----------
     Each event points at the other (print_with). The waiting magnets of the other event join this
     event's sheets, each printed with its own event's overlay (or none). */
  function allOrders() { return state.partner ? state.orders.concat(state.partner.orders) : state.orders; }
  async function fetchOverlay(ev) {
    try {
      var r = await sb.storage.from('overlays').download(ev.overlay_path);
      if (r.error) throw r.error;
      var pic = await decodeBlob(r.data);
      return { img: pic.img, iw: pic.iw, ih: pic.ih, scale: Number(ev.overlay_scale) || 1, cx: ev.overlay_x == null ? 0.5 : Number(ev.overlay_x), cy: ev.overlay_y == null ? 0.5 : Number(ev.overlay_y) };
    } catch (err) { return null; }
  }
  async function loadPartner() {
    var ev = state.event, pid = ev && ev.print_with;
    if (!pid || pid === ev.id) { state.partner = null; renderPrintWith(); return; }
    var got = await Promise.all([
      sb.from('orders').select(ORDER_COLS).eq('event_id', pid).order('order_no', { ascending: true }),
      sb.from('events').select('*').eq('id', pid).maybeSingle()
    ]);
    if (got[0].error || got[1].error) return;   /* keep what we had until the connection is back */
    var pev = got[1].data;
    if (!pev || !state.event || state.event.print_with !== pid) { state.partner = null; renderPrintWith(); return; }
    got[0].data.forEach(function (o) { o.order_photos.sort(byCreated); });
    var key = pev.overlay_path ? [pev.overlay_path, pev.overlay_scale, pev.overlay_x, pev.overlay_y].join('|') : '';
    var old = state.partner && state.partner.event.id === pid ? state.partner : null;
    var ov = !key ? null : old && old.ovKey === key ? old.overlay : await fetchOverlay(pev);
    state.partner = { event: pev, orders: got[0].data, overlay: ov, ovKey: !key || ov ? key : null };
    renderPrintWith();
  }
  /* the other event's magnets carry its initials on the sheet label, which only fits a few letters */
  function shortName(ev) {
    var words = String(ev.name || '').replace(/[^A-Za-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
    var tag = words.slice(0, 3).map(function (w) { return w[0].toUpperCase(); }).join('');
    return tag || 'EV';
  }
  function rowOverlay(r) { return r.ev && state.partner && r.ev.id === state.partner.event.id ? state.partner.overlay : state.overlay; }
  function renderPrintWith() {
    var ev = state.event; if (!ev) return;
    var sel = $('print-with'), keep = ev.print_with || '', busy = document.activeElement === sel;
    sel.parentNode.classList.toggle('unset', !keep);
    if (!busy) sel.replaceChildren();
    if (!busy) { var none = document.createElement('option'); none.value = ''; none.textContent = 'No, only this event'; sel.appendChild(none); }
    if (!busy) {
      (state.events || []).forEach(function (x) {
        if (x.id === ev.id || (x.status !== 'live' && x.id !== keep)) return;
        var o = document.createElement('option'); o.value = x.id; o.textContent = x.name; sel.appendChild(o);
      });
      if (keep && !Array.prototype.some.call(sel.options, function (o) { return o.value === keep; })) {
        var gone = document.createElement('option'); gone.value = keep; gone.textContent = state.partner ? state.partner.event.name : 'Another event'; sel.appendChild(gone);
      }
      sel.value = keep;
    }
    var p = state.partner, n = 0;
    if (p) p.orders.forEach(function (o) { if (o.status !== 'done' && !awaitingPay(o)) o.order_photos.forEach(function (ph) { if (!ph.printed_at) n += ph.qty; }); });
    $('print-with-note').hidden = !keep || (simpleOn() && (!p || !n));
    $('print-with-note').textContent = !keep ? '' : !p ? 'Loading the other event.'
      : 'Sheets here also take ' + plural(n, 'waiting magnet') + ' from "' + p.event.name + '". On the sheet their labels start with "' + shortName(p.event) + '".' +
        (p.event.overlay_path && !p.overlay ? ' Its overlay has not loaded yet, so they wait until it does.' : '');
  }
  /* simple layout: the choice sits in Event settings, and the Print card only says so when another event's
     magnets are really on the way onto these sheets */
  function placePrintWith() {
    var pick = $('print-with').parentNode, say = $('print-with-note'), simple = simpleOn(), home = simple ? $('share-home') : $('print-card');
    if (pick.parentNode === home) return;
    if (simple) home.appendChild(pick); else home.insertBefore(pick, say);
  }
  $('print-with').addEventListener('change', async function () {
    var ev = state.event; if (!ev) return;
    var pick = this.value || null, before = ev.print_with || null, sel = this;
    sel.disabled = true;
    try {
      /* pair both ways, and let go of any old pairing */
      var ups = [sb.from('events').update({ print_with: pick }).eq('id', ev.id)];
      if (before && before !== pick) ups.push(sb.from('events').update({ print_with: null }).eq('id', before).eq('print_with', ev.id));
      if (pick) ups.push(sb.from('events').update({ print_with: ev.id }).eq('id', pick));
      var out = await Promise.all(ups);
      var bad = out.filter(function (r) { return r.error; })[0];
      if (bad) throw bad.error;
      ev.print_with = pick; state.event.print_with = pick;
      (state.events || []).forEach(function (x) { if (x.id === ev.id) x.print_with = pick; if (x.id === pick) x.print_with = ev.id; if (before && x.id === before && before !== pick) x.print_with = null; });
      state.partner = null; state.sig = '';
      note('print-msg', pick ? 'Sheets now share space with the other event. The other event shares with this one too.' : 'Sheets are back to this event only.', 'good');
      await loadOrders();
    } catch (err) {
      sel.value = before || '';
      if (!lostSession(err)) note('print-msg', 'That did not save. Check the connection and try again.', 'bad');
    }
    sel.disabled = false;
  });

  /* A sheet built here but not opened yet: keep its magnets reserved, and drop it if another device got there first. */
  function checkPending() {
    var pend = state.pending; if (!pend || pend.marked) return;
    var now = {};
    allOrders().forEach(function (o) { o.order_photos.forEach(function (p) { now[p.id] = p; }); });
    var lost = pend.rows.some(function (r) {
      var p = now[r.photo.id];
      return !p || (pend.claimed.indexOf(r.photo.id) >= 0 && (p.printed_at || heldElsewhere(p)));
    });
    if (lost) {
      discardPending();
      note('print-msg', 'Another device printed or changed some of those magnets, so that sheet was cancelled. Nothing is lost: press the print button again.', 'bad');
      return;
    }
    if (pend.claimed.length && Date.now() - pend.claimedAt > 60000) {
      pend.claimedAt = Date.now();
      sb.rpc('claim_photos', { p_ids: pend.claimed, p_device: DEVICE }).then(function () {}, function () {});
    }
  }
  /* The photo file for a path, downloaded once. */
  function photoBlob(path) {
    if (!state.blobs.has(path)) {
      state.blobs.set(path, sb.storage.from('uploads').download(path).then(function (r) {
        if (r.error) throw r.error;
        return { blob: r.data };
      }).catch(function (err) { state.blobs.delete(path); throw err; }));
    }
    return state.blobs.get(path);
  }
  /* The decoded full-quality picture for a path, ready to draw (print sheets and the Fix screen). Only the
     last few are kept: a busy event has dozens of large photos, and a phone or iPad has only so much memory. */
  var KEEP_FULL = 10;
  function photoPic(path) {
    if (state.pics.has(path)) { var hit = state.pics.get(path); state.pics.delete(path); state.pics.set(path, hit); return hit; }
    while (state.pics.size >= KEEP_FULL) state.pics.delete(state.pics.keys().next().value);
    /* the downloaded files are much smaller than decoded pictures: keep more of them, so printing rarely downloads again */
    while (state.blobs.size >= 40 && !state.blobs.has(path)) state.blobs.delete(state.blobs.keys().next().value);
    var pr = photoBlob(path).then(function (b) {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(b.blob), img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); resolve({ img: img, iw: img.naturalWidth, ih: img.naturalHeight }); };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('DECODE')); };
        img.src = url;
      });
    }).catch(function (err) { if (state.pics.get(path) === pr) state.pics.delete(path); throw err; });
    state.pics.set(path, pr);
    return pr;
  }
  /* A small copy for the order list, made once from the full photo and kept. */
  function photoThumb(path) {
    if (!state.thumbs) state.thumbs = new Map();
    if (!state.thumbs.has(path)) {
      state.thumbs.set(path, photoPic(path).then(function (pic) {
        var k = Math.min(1, 480 / Math.max(pic.iw, pic.ih)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(pic.iw * k)); c.height = Math.max(1, Math.round(pic.ih * k));
        var g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(pic.img, 0, 0, c.width, c.height);
        return { img: c, iw: c.width, ih: c.height };
      }).catch(function (err) { state.thumbs.delete(path); throw err; }));
    }
    return state.thumbs.get(path);
  }
  /* How a photo is framed: the guest's choice, or the staff fix saved over it. */
  function framing(p) {
    return { zoom: Number(p.crop_zoom) || 1, cx: p.crop_x == null ? 0.5 : Number(p.crop_x), cy: p.crop_y == null ? 0.5 : Number(p.crop_y), fit: p.crop_fit === true,
      fz: Number(p.fit_zoom) || 1, fx: p.fit_x == null ? 0.5 : Number(p.fit_x), fy: p.fit_y == null ? 0.5 : Number(p.fit_y),
      /* the guest's own placement of the overlay, if they moved it */
      os: p.ov_scale == null ? null : Number(p.ov_scale), ox: p.ov_x == null ? null : Number(p.ov_x), oy: p.ov_y == null ? null : Number(p.ov_y), ovOff: p.ov_off === true };
  }
  /* front = true draws only the front of the magnet (every picture on screen); without it the whole
     printed square is drawn, including the part that rolls over the edge (the print sheets). */
  function drawFramed(canvas, pic, f, front, eventOverlay, lift) {
    var base = eventOverlay === undefined ? state.overlay : eventOverlay;
    var g = canvas.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
    g.imageSmoothingQuality = 'high';
    var item = { img: pic.img, iw: pic.iw, ih: pic.ih, zoom: f.zoom, cx: f.cx, cy: f.cy, fit: f.fit, fz: f.fz, fx: f.fx, fy: f.fy, os: f.os, ox: f.ox, oy: f.oy, ovOff: f.ovOff };
    if (front) { C.drawFront(g, item, base, canvas.width); return; }
    C.drawCrop(g, item, 0, 0, canvas.width);
    if (lift) C.brighten(g, canvas.width, lift);
    C.drawOverlay(g, C.overlayFor(base, item), 0, 0, canvas.width);
  }
  /* Pay first, on events with online payment: a guest's order is held back from printing until it is paid,
     on the phone through Square or at the table in cash (staff tap Mark paid). Staff can still print one
     anyway (pay_status 'table'), for when a payment does not go through. Free events and events without
     online payment never hold orders, and staff orders never wait. An order that already has printed
     magnets is made, so holding it again would only get in the way. */
  function awaitingPay(o) {
    if (o.paid_at || o.staff_made || o.status !== 'new') return false;
    if (o.order_photos.some(function (p) { return p.printed_at; })) return false;
    return o.pay_status === 'pending' || o.pay_status === 'failed';
  }
  function awaitingCount() {
    var n = 0;
    allOrders().forEach(function (o) { if (o.status !== 'done' && awaitingPay(o)) o.order_photos.forEach(function (p) { if (!p.printed_at) n += p.qty; }); });
    return n;
  }
  function waitingRows() {
    var rows = [], p = state.partner;
    function add(list, ev) {
      list.forEach(function (o) {
        if (o.status === 'done' || awaitingPay(o)) return;
        o.order_photos.forEach(function (ph) { if (!ph.printed_at && !heldElsewhere(ph) && !onMySheet(ph)) rows.push({ order: o, photo: ph, ev: ev }); });
      });
    }
    add(state.orders, state.event);
    /* the other event's magnets wait if its overlay has not loaded, so nothing prints without it */
    if (p && (!p.event.overlay_path || p.overlay)) add(p.orders, p.event);
    /* oldest first across both events, so nobody waits longer because of the other event */
    if (p) rows.sort(function (a, b) { return byCreated(a.order, b.order) || byCreated(a.photo, b.photo); });
    return rows;
  }
  /* On the sheet this device has built but not opened yet. */
  function onMySheet(p) {
    var pend = state.pending;
    return !!pend && !pend.marked && !p.printed_at && pend.claimed.indexOf(p.id) >= 0;
  }
  function mineCount() {
    var n = 0;
    allOrders().forEach(function (o) { if (o.status !== 'done') o.order_photos.forEach(function (p) { if (onMySheet(p)) n += p.qty; }); });
    return n;
  }
  function tally(rows) { return rows.reduce(function (n, r) { return n + r.photo.qty; }, 0); }
  /* Magnets sitting on a sheet that another device is printing right now. */
  function heldCount() {
    var n = 0;
    allOrders().forEach(function (o) { if (o.status !== 'done') o.order_photos.forEach(function (p) { if (heldElsewhere(p)) n += p.qty; }); });
    return n;
  }
  /* The oldest waiting magnets that fill whole sheets with no empty squares. Photos are never split:
     if the count is not a multiple of a sheet, the newest ones that make up the difference wait. */
  function fullSheetRows(rows, per) {
    var total = tally(rows), n = rows.length, cap = Math.min(total, 240);
    if (total < per) return [];
    var reach = [new Uint8Array(cap + 1)], i, s;
    reach[0][0] = 1;
    for (i = 0; i < n; i++) {
      var q = rows[i].photo.qty, prev = reach[i], next = new Uint8Array(prev);
      for (s = q; s <= cap; s++) if (prev[s - q]) next[s] = 1;
      reach.push(next);
    }
    var drop = -1;
    for (s = total % per; s <= cap; s += per) if (reach[n][s]) { drop = s; break; }
    if (drop < 0 || drop === total) return [];
    var keep = [];
    for (i = n - 1; i >= 0; i--) {
      var qty = rows[i].photo.qty;
      if (drop >= qty && reach[i][drop - qty]) drop -= qty; else keep.unshift(rows[i]);
    }
    return keep;
  }
  function renderSheetMeter() {
    var per = layout().per, rows = waitingRows(), waiting = tally(rows), full = tally(fullSheetRows(rows, per));
    var sheets = full / per, rest = waiting - full, held = heldCount(), mine = mineCount(), special = state.event && kindOf(state.event) === 'private';
    var shown = full ? per : waiting % per, cells = $('mini').children;
    for (var i = 0; i < cells.length; i++) cells[i].className = i < shown ? 'on' : '';
    $('mini').className = 'minisheet' + (full ? ' full' : '');
    var missing = (per - rest % per) % per, text;
    if (!waiting) text = mine ? 'Nothing else is waiting to print.' : 'Nothing is waiting to print.';
    else if (full) text = plural(sheets, 'full sheet') + ' ready (' + plural(full, 'magnet') + ').' + (rest ? ' ' + rest + ' more waiting, ' + missing + ' short of the next sheet.' : '');
    else if (waiting < per && isBooth()) text = waiting + ' of ' + per + ' on this sheet. It is ready to print when ' + missing + ' more ' + (missing === 1 ? 'comes' : 'come') + ' in.';
    else if (waiting < per) text = waiting + ' of ' + per + ' waiting. ' + missing + ' more ' + (missing === 1 ? 'fills' : 'fill') + ' the sheet.';
    else text = plural(waiting, 'magnet') + ' waiting. ' + missing + ' more ' + (missing === 1 ? 'fills' : 'fill') + ' the last sheet.';
    $('sheet-text').textContent = text;
    $('sheet-held').textContent = [
      mine ? plural(mine, 'magnet') + (mine === 1 ? ' is' : ' are') + ' on your sheet below, ready to open.' : '',
      held ? plural(held, 'magnet') + (held === 1 ? ' is' : ' are') + ' on a sheet another device is printing right now.' : '',
      awaitingCount() ? plural(awaitingCount(), 'magnet') + (awaitingCount() === 1 ? ' is' : ' are') + ' waiting for payment. They print once paid.' : ''
    ].filter(Boolean).join(' ');
    var one = $('print-one'), all = $('print-all');
    /* one sheet at a time on each device: open or cancel the ready one first */
    one.disabled = !full || mine > 0; all.disabled = mine > 0;
    one.textContent = full ? 'Print ' + plural(sheets, 'full sheet') + ' (' + plural(full, 'magnet') + ')' : 'No full sheet yet';
    one.className = 'btn' + (full ? ' primary' : '');
    all.hidden = !rest;
    all.textContent = full || waiting > per ? 'Print everything waiting (' + plural(waiting, 'magnet') + ', ' + plural(Math.ceil(waiting / per), 'sheet') + ')'
      : 'Print ' + (waiting === 1 ? 'this 1' : 'these ' + waiting) + ' now (part of a sheet)';
    all.className = 'btn' + (!full && !special ? ' primary' : '');
    if (isBooth() && rest) {
      all.className = 'btn small';
      all.textContent = full ? 'Print everything, part sheet too (' + plural(waiting, 'magnet') + ')' : 'End of the event? Print ' + (waiting === 1 ? 'this 1' : 'these ' + waiting) + ' on a part sheet';
    }
    /* simple layout: no queue but orders to get done? Print the part sheet as it is, or fill it first with Add to sheet */
    one.hidden = false;
    if (simpleOn()) {
      one.hidden = !full;
      var spots = missing + (missing === 1 ? ' spot' : ' spots') + ' empty';
      var pages = Math.ceil(waiting / per);
      if (rest) {
        /* a booth waits for full sheets; anywhere else, printing what is here is the next step */
        all.className = 'btn' + (full ? ' small' : isBooth() ? '' : ' primary');
        all.textContent = full ? 'Print all ' + waiting + ' on ' + plural(pages, 'sheet') + ' (' + spots + ')'
          : pages > 1 ? 'Print all ' + waiting + ' on ' + plural(pages, 'sheet') + ' (' + spots + ')'
          : 'Print ' + (waiting === 1 ? 'this 1' : 'these ' + waiting) + ' now (' + spots + ')';
      }
      if (full) one.textContent = sheets === 1 ? 'Print the full sheet (' + full + ')' : 'Print the ' + sheets + ' full sheets (' + full + ')';
      $('print-card').classList.toggle('noheld', !$('sheet-held').textContent);
      if (waiting && !full && pages > 1) $('sheet-text').textContent = plural(waiting, 'magnet') + ' waiting on ' + plural(pages, 'sheet') + '.';
      else if (waiting && !full) $('sheet-text').textContent = waiting + ' of ' + per + ' on this sheet. Print it now, or fill the ' + (missing === 1 ? 'empty spot' : missing + ' empty spots') + ' first.';
    }
  }
  function layout() { return Sheet.geometry(T); }
  function renderFilter() {
    Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-filter]'), function (b) { b.setAttribute('aria-pressed', String(b.dataset.filter === state.filter)); });
  }
  Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-filter]'), function (b) {
    b.addEventListener('click', function () { state.filter = b.dataset.filter; renderFilter(); renderOrders(); });
  });
  $('layout-toggle').addEventListener('click', function () {
    var simple = simpleOn();
    try { if (simple) localStorage.setItem('sona-staff-layout', 'old'); else localStorage.removeItem('sona-staff-layout'); } catch (err) {}
    state.open = {};
    if (state.filter !== 'todo') { state.filter = 'todo'; renderFilter(); }
    if (!simple) $('late-bar').classList.remove('float');
    applyLayout(); renderPrintWith(); renderOrders();
    tell(simple ? 'Old layout is back on this device.' : 'Simple layout is on.');
  });
  $('go-setup').addEventListener('click', function () {
    var card = document.querySelector('#view-event .card.sign');
    if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('show-qr').addEventListener('click', function () {
    if ($('qr').scrollIntoView) $('qr').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  /* simple layout: a printed order leaves To print by itself; Picked up is a tab only where customers pay */
  function tabOf(o) { return o.status === 'new' ? 'todo' : o.status === 'done' && takesMoney() ? 'all' : 'done'; }
  $('order-search').addEventListener('input', function () { state.query = this.value.trim().toLowerCase(); renderOrders(); });

  function renderOrders() {
    try { renderSummary(); } catch (err) {}
    try { checkLate(); } catch (err) {}
    var rank = { 'new': 0, printed: 1, done: 2 }, per = layout().per;
    var waiting = tally(waitingRows()) + heldCount() + mineCount(), printedCount = 0;
    state.orders.forEach(function (o) { o.order_photos.forEach(function (p) { if (p.printed_at) printedCount += p.qty; }); });
    var doneCount = state.orders.filter(function (o) { return o.status === 'done'; }).length;
    $('st-waiting').textContent = waiting;
    $('st-printed').textContent = printedCount;
    renderSheetMeter();
    $('st-orders').textContent = state.orders.length;
    renderPlan();
    $('st-done').textContent = doneCount;
    var unpaid = 0, collected = 0;
    state.orders.forEach(function (o) { if (o.paid_at) collected += Number(o.paid_amount) || 0; else if (!o.staff_made) unpaid++; });
    $('st-unpaid').textContent = unpaid;
    $('st-collected').textContent = C.money(collected);
    var simple = simpleOn(), toPrint = state.orders.filter(function (o) { return o.status === 'new'; }).length;
    var gone = simple && takesMoney() ? doneCount : 0;
    var labels = simple ? { todo: 'To print (' + toPrint + ')', done: 'Printed (' + (state.orders.length - toPrint - gone) + ')', all: 'Picked up (' + gone + ')' }
      : { todo: 'To do (' + (state.orders.length - doneCount) + ')', done: 'Picked up (' + doneCount + ')', all: 'All (' + state.orders.length + ')' };
    Array.prototype.forEach.call(document.querySelectorAll('.seg button[data-filter]'), function (b) { b.textContent = labels[b.dataset.filter]; });

    var q = state.query.replace(/^#/, '');
    var shown = state.orders.filter(function (o) {
      if (q) return String(o.order_no) === q || o.guest_name.toLowerCase().indexOf(q) >= 0 || (o.contact || '').toLowerCase().indexOf(q) >= 0;
      if (simple) return tabOf(o) === state.filter;
      return state.filter === 'all' || (state.filter === 'done') === (o.status === 'done');
    }).sort(function (a, b) {
      /* simple layout: oldest first while waiting, and the one printed last on top once printed */
      if (simple && a.status !== 'new' && b.status !== 'new') return (lastPrinted(b) - lastPrinted(a)) || (b.order_no - a.order_no);
      return (rank[a.status] - rank[b.status]) || (a.order_no - b.order_no);
    });

    var ul = $('orders'); ul.replaceChildren();
    $('orders-empty').textContent = shown.length ? '' :
      q ? 'No order matches "' + state.query + '".' :
      !state.orders.length ? (simple && isHome() ? 'No orders yet. Tap Add photos to start one.' : 'No orders yet. They appear here within a few seconds of a guest sending one.') :
      simple ? (state.filter === 'todo' ? 'Nothing is waiting to print.' : state.filter === 'all' ? 'Nothing has been picked up yet.' : 'Nothing here right now.') :
      state.filter === 'todo' ? 'Nothing left to do. Every order has been picked up.' : 'No orders have been picked up yet.';
    /* photo booth: one tap tells every guest whose magnet is printed that it is ready */
    var toTell = isBooth() ? state.orders.filter(function (o) { return o.status === 'printed' && !o.ready_at; }) : [];
    $('booth-tools').hidden = !toTell.length || simple;
    $('booth-tools-text').textContent = toTell.length === 1 ? '1 printed magnet is made? Tell that guest it is ready.' : toTell.length + ' printed magnets are made? Tell those guests they are ready.';
    $('ready-all').textContent = toTell.length === 1 ? 'Tell 1 guest' : 'Tell all ' + toTell.length + ' guests';
    shown.forEach(function (o) {
      /* photo booth: dozens of one-magnet orders, so each is one slim row until More is tapped */
      if (simple) { ul.appendChild(simpleRow(o)); return; }
      if (isBooth() && !state.open[o.id] && !awaitingPay(o)) { ul.appendChild(slimRow(o)); return; }
      var li = el('li', 'order' + (o.status === 'new' ? ' waiting' : '') + (state.fresh[o.id] ? ' fresh' : ''));
      var head = el('div', 'row between');
      var who = el('div', 'row');
      who.appendChild(el('span', 'no', '#' + o.order_no));
      who.appendChild(el('strong', null, o.guest_name));
      if (o.contact) who.appendChild(el('span', 'note', o.contact));
      head.appendChild(who);
      var meta = el('div', 'row');
      var count = o.order_photos.reduce(function (n, p) { return n + p.qty; }, 0);
      var money = priced();
      var cost = o.paid_at && o.paid_amount != null ? Number(o.paid_amount) : C.priceFor(count);
      if (money && cost != null && !o.staff_made) meta.appendChild(el('strong', 'price', C.money(cost)));
      if (o.staff_made) meta.appendChild(el('span', 'chip online', 'Staff order'));
      var held = awaitingPay(o);
      if (money && !o.staff_made) meta.appendChild(held ? el('span', 'chip held', 'Not paid yet')
        : el('span', 'chip ' + (o.paid_at ? (o.square_payment_id ? 'paid online' : 'paid') : 'unpaid'), o.paid_at ? (o.square_payment_id ? 'Paid online' : 'Paid') : 'Not paid'));
      meta.appendChild(el('span', 'note', plural(count, 'magnet') + ', ' + new Date(when(o.created_at)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })));
      var label = o.status === 'new' ? (held ? 'Waiting for payment' : 'Waiting to print') : o.status === 'printed' ? 'Printed' : 'Picked up';
      var busyElsewhere = o.status === 'new' && o.order_photos.some(heldElsewhere);
      if (!held || !money) meta.appendChild(el('span', 'chip ' + (busyElsewhere ? 'held' : o.status), busyElsewhere ? 'Printing on another device' : label));
      if (state.over && state.over[o.id]) meta.appendChild(el('span', 'chip held', 'Over plan'));
      if (o.ready_at && o.status !== 'done') meta.appendChild(el('span', 'chip ready', 'Ready, guest told'));
      if (o.tip_amount > 0) meta.appendChild(el('span', 'chip paid', C.money(Number(o.tip_amount)) + ' tip'));
      head.appendChild(meta);
      li.appendChild(head);

      if (o.note) li.appendChild(el('p', 'guest-note', 'Note: ' + o.note));
      var thumbs = el('div', 'thumbs'), canCopy = o.status === 'new';
      o.order_photos.forEach(function (p) {
        thumbs.appendChild(photoTile(o, p, canCopy));
      });
      li.appendChild(thumbs);
      var many = o.order_photos.length > 1;
      li.appendChild(el('p', 'note', (many ? plural(o.order_photos.length, 'photo') + ', ' + plural(count, 'magnet') + '. ' : '') +
        'Tap a photo to fix how it is framed' + (canCopy ? '; set the copies under it.' : '.')));

      var actions = el('div', 'row');
      /* not paid: take the payment, print it anyway if a payment did not go through, or clear a no-show */
      if (held) {
        li.appendChild(el('p', 'note', 'Prints once paid. Tap Mark paid when they pay you at the table, or it starts by itself when they pay on their phone.'));
        var take = el('button', 'btn small primary', 'Mark paid' + (cost != null ? ' ' + C.money(cost) : '')); take.type = 'button';
        take.addEventListener('click', function () { setOrder(o, { paid_at: new Date().toISOString(), paid_amount: cost }); });
        actions.appendChild(take);
        var anyway = el('button', 'btn small', 'Print without payment'); anyway.type = 'button';
        anyway.title = 'For when a payment did not go through: it goes into the print queue, still marked Not paid';
        anyway.addEventListener('click', function () { printUnpaid(o); });
        actions.appendChild(anyway);
        var drop = el('button', 'btn small', 'Remove, never paid'); drop.type = 'button';
        drop.addEventListener('click', function () { removeUnpaid(o); });
        actions.appendChild(drop);
        li.appendChild(actions);
        ul.appendChild(li);
        return;
      }
      if (money && !o.paid_at && !o.staff_made) {
        var pay = el('button', 'btn small primary', 'Mark paid' + (cost != null ? ' ' + C.money(cost) : '')); pay.type = 'button';
        pay.addEventListener('click', function () { setOrder(o, { paid_at: new Date().toISOString(), paid_amount: cost }); });
        actions.appendChild(pay);
      }
      var printed = o.order_photos.some(function (p) { return p.printed_at; });
      var one = el('button', 'btn small' + (o.status === 'new' ? ' primary' : ''), printed ? 'Print this order again' : 'Print this order'); one.type = 'button';
      one.addEventListener('click', function () { makeSheets('order', o); });
      actions.appendChild(one);
      /* Ready: the guest's phone shows "Your magnets are ready" */
      if (o.status !== 'done' && !o.ready_at) {
        var ready = el('button', 'btn small' + (printed ? ' primary' : ''), 'Ready for pickup'); ready.type = 'button';
        ready.title = "Tells the guest's phone their magnets are ready";
        ready.addEventListener('click', function () { setOrder(o, { ready_at: new Date().toISOString() }); });
        actions.appendChild(ready);
      }
      if (o.status !== 'done' && o.ready_at) {
        var notReady = el('button', 'btn small', 'Not ready yet'); notReady.type = 'button';
        notReady.addEventListener('click', function () { setOrder(o, { ready_at: null }); });
        actions.appendChild(notReady);
      }
      if (o.status !== 'done') {
        var done = el('button', 'btn small' + (o.ready_at ? ' primary' : ''), 'Picked up'); done.type = 'button';
        done.addEventListener('click', function () { setOrder(o, { status: 'done' }); });
        actions.appendChild(done);
      } else {
        var undo = el('button', 'btn small', 'Not picked up yet'); undo.type = 'button';
        var allPrinted = o.order_photos.every(function (p) { return p.printed_at; });
        undo.addEventListener('click', function () { setOrder(o, { status: allPrinted ? 'printed' : 'new' }); });
        actions.appendChild(undo);
      }
      if (printed && o.status !== 'done') {
        var again = el('button', 'btn small', 'Put back in the print queue'); again.type = 'button';
        again.addEventListener('click', async function () {
          var r = await sb.from('order_photos').update({ printed_at: null, claimed_at: null, claimed_by: null }).eq('order_id', o.id);
          if (lostSession(r.error)) return;
          if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); return; }
          setOrder(o, { status: 'new' });
        });
        actions.appendChild(again);
      }
      if (money && o.paid_at && !o.square_payment_id) {
        var unpay = el('button', 'btn small', 'Undo paid'); unpay.type = 'button';
        unpay.addEventListener('click', function () { setOrder(o, { paid_at: null, paid_amount: null }); });
        actions.appendChild(unpay);
      }
      if (isHome()) actions.appendChild(addLink(o, 'btn small'));
      var gone = el('button', 'btn small danger', 'Remove order'); gone.type = 'button';
      gone.addEventListener('click', function () { removeOrder(o); });
      actions.appendChild(gone);
      if (isBooth()) {
        var less = el('button', 'btn small', 'Show less'); less.type = 'button';
        less.addEventListener('click', function () { delete state.open[o.id]; renderOrders(); });
        actions.appendChild(less);
      }
      li.appendChild(actions);
      ul.appendChild(li);
    });
  }
  /* Magnets claimed against the number planned for the event. Nothing is blocked at the plan: this shows where
     the cutoff was and how far past it you are, and orders past it carry an "Over plan" tag. */
  function magnetsIn(o) { return o.order_photos.reduce(function (n, p) { return n + p.qty; }, 0); }
  function renderPlan() {
    var planned = state.event && state.event.planned, box = $('plan');
    state.over = {};
    box.hidden = !planned;
    $('claimed-line').hidden = !planned;
    $('plan-tools').hidden = !planned;
    if (!planned) return;
    var claimed = 0, from = state.event.plan_from ? when(state.event.plan_from) : 0;
    /* after a reset, only orders sent since then count (test orders before it do not) */
    $('plan-since').hidden = !from; $('plan-undo').hidden = !from;
    $('plan-since').textContent = from ? 'Counting orders sent since ' + new Date(from).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.' : '';
    state.orders.slice().sort(function (a, b) { return a.order_no - b.order_no; }).forEach(function (o) {
      if (from && when(o.created_at) < from) return;
      claimed += magnetsIn(o);
      if (claimed > planned) state.over[o.id] = true;
    });
    var over = claimed - planned;
    box.className = 'planbar' + (over > 0 ? ' over' : over === 0 ? ' full' : '');
    /* the same count, big, at the top of the orders */
    var line = $('claimed-line');
    line.hidden = false;
    line.className = 'claimedline' + (over > 0 ? ' over' : '');
    $('claimed-num').textContent = String(claimed);
    $('claimed-of').textContent = over > 0 ? 'magnets claimed: ' + over + ' over the plan of ' + planned : 'of ' + planned + ' magnets claimed';
    $('claimed-sub').textContent = (over > 0 ? 'Every one past ' + planned + ' is extra. ' : (planned - claimed) + ' to go. ') + (from ? 'Counting since ' + new Date(from).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '.' : 'Counting every order.');
    $('plan-fill').style.width = Math.min(100, Math.round(claimed / planned * 100)) + '%';
    $('plan-text').textContent = over > 0 ? claimed + ' magnets claimed. That is ' + over + ' over your plan of ' + planned + '.'
      : over === 0 ? 'All ' + planned + ' planned magnets are claimed. Anything more is extra.'
      : claimed + ' of ' + planned + ' planned magnets claimed. ' + (-over) + ' to go.';
  }
  function lastPrinted(o) { return o.order_photos.reduce(function (t, p) { return Math.max(t, p.printed_at ? when(p.printed_at) : 0); }, 0); }
  function toPrintCard() { var card = $('print-card'); if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  function photoTile(o, p, canCopy) {
    /* each photo is a tile: the photo (tap to fix it), and under it how many copies print */
    var tile = el('div', 'ptile');
    var t = el('button', 'thumb' + (p.printed_at ? ' printed' : '')); t.type = 'button';
    t.title = 'Fix how this photo is framed';
    t.setAttribute('aria-label', 'Fix photo for order ' + o.order_no);
    var cv = document.createElement('canvas'); cv.width = cv.height = 132;
    photoThumb(p.path).then(function (pic) { drawFramed(cv, pic, framing(p), true); }).catch(function () { t.title = 'Photo could not load'; });
    t.appendChild(cv);
    /* the guest took the overlay off this one: say so, so nobody thinks it is missing by mistake */
    if (p.ov_off && state.event && state.event.overlay_path) { t.appendChild(el('span', 'nooverlay', 'No overlay')); t.title = 'The guest removed the overlay from this photo. Tap to fix the framing.'; }
    t.addEventListener('click', function () { openFix(o, p); });
    tile.appendChild(t);
    /* extra copies, say a group that wants the same photo for everyone: set before it prints,
       and the copies fill sheets with everything else */
    if (canCopy && !p.printed_at && !heldElsewhere(p)) {
      var box = el('div', 'qty mini'), less = el('button', null, '\u2212'), out = el('output', null, String(p.qty)), more = el('button', null, '+');
      less.type = more.type = 'button';
      less.setAttribute('aria-label', 'One fewer copy of this photo, order ' + o.order_no); more.setAttribute('aria-label', 'One more copy of this photo, order ' + o.order_no);
      less.disabled = p.qty <= 1; more.disabled = p.qty >= 100;
      less.addEventListener('click', function () { setCopies(p, p.qty - 1); });
      more.addEventListener('click', function () { setCopies(p, p.qty + 1); });
      box.appendChild(less); box.appendChild(out); box.appendChild(more);
      tile.appendChild(box);
    } else tile.appendChild(el('span', 'tileqty', p.printed_at ? 'Printed' + (p.qty > 1 ? ' x' + p.qty : '') : 'x' + p.qty));
    if (o.order_photos.length > 1 && !heldElsewhere(p)) {
      var del = el('button', 'tiledel', 'Delete'); del.type = 'button';
      del.setAttribute('aria-label', 'Delete this photo from order ' + o.order_no);
      del.addEventListener('click', function () { deletePhoto(o, p); });
      tile.appendChild(del);
    }
    return tile;
  }
  /* "3:05 PM" today, "Dec 17" on any other day */
  function clock(t) {
    var d = new Date(t), today = d.toDateString() === new Date().toDateString();
    return d.toLocaleString([], today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  }
  function button(cls, text, title, tap) {
    var b = el('button', cls, text); b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', tap);
    return b;
  }
  function costOf(o) { return o.paid_at && o.paid_amount != null ? Number(o.paid_amount) : C.priceFor(magnetsIn(o)); }
  function owes(o) { return takesMoney() && !o.staff_made && !o.paid_at; }
  function payButton(o, cls) {
    var cost = costOf(o);
    return button(cls, 'Mark paid' + (cost != null ? ' ' + C.money(cost) : ''), '', function () { setOrder(o, { paid_at: new Date().toISOString(), paid_amount: cost }); });
  }
  /* Home orders: more photos for an order already made, printed or not. Opens the same page as Add photos, set to this order. */
  function addLink(o, cls) {
    var a = el('a', cls, '+ Add photos');
    a.href = '/admin/order/' + encodeURIComponent(state.event.slug) + '?staff=1&add=' + encodeURIComponent(o.id);
    if (!asApp()) { a.target = '_blank'; a.rel = 'noopener'; }
    a.setAttribute('aria-label', 'Add photos to the order for ' + o.guest_name);
    a.addEventListener('click', function (e) { e.stopPropagation(); });
    return a;
  }
  /* magnets of a partly printed order that still have to print */
  function leftIn(o) { return o.order_photos.reduce(function (n, p) { return n + (p.printed_at ? 0 : p.qty); }, 0); }
  function printAgain(o) {
    /* a magnet that came out wrong needs one more copy, not the whole group again */
    if (o.status !== 'new' && o.order_photos.length === 1) makeSheets('photo', o, o.order_photos[0]);
    /* some of it is printed already (photos were added, or part went on a full sheet): only the rest */
    else if (o.status === 'new' && leftIn(o) && leftIn(o) < magnetsIn(o)) makeSheets('rest', o);
    else makeSheets('order', o);
    toPrintCard();
  }
  /* Simple layout: photo, name, and the one thing to do next. An order with one photo opens straight into the photo;
     anything with more to it (several photos, a payment, a guest to tell) opens in place, right under its name. */
  function simpleRow(o) {
    var waiting = o.status === 'new', held = awaitingPay(o), count = magnetsIn(o), first = o.order_photos[0], one = o.order_photos.length === 1;
    var money = takesMoney(), partly = waiting && o.order_photos.some(function (p) { return p.printed_at; });
    var busy = waiting && o.order_photos.some(heldElsewhere);
    var folds = !one || money || held || !(isBooth() || isHome()), opened = folds && !!state.open[o.id];
    function open() {
      if (!folds) { if (first) openFix(o, first); return; }
      if (opened) delete state.open[o.id]; else state.open[o.id] = true;
      renderOrders();
    }
    var act = el('div', 'slimact');
    if (held || (owes(o) && !waiting)) act.appendChild(payButton(o, 'btn small primary'));
    else if (waiting) {
      if (owes(o)) act.appendChild(payButton(o, 'btn small'));
      var go = button('btn small', 'Print now', 'Prints this order by itself, without waiting for a full sheet', function () { printAgain(o); });
      go.disabled = busy; go.setAttribute('aria-label', 'Print the order for ' + o.guest_name);
      act.appendChild(go);
    } else if (money && !o.staff_made && o.status === 'printed') {
      /* customers are waiting on their phones: tell them, then hand it over */
      act.appendChild(o.ready_at ? button('btn small primary', 'Picked up', 'Moves it to the Picked up tab', function () { setOrder(o, { status: 'done' }); })
        : button('btn small primary', 'Ready', "Tells the guest's phone their magnets are ready", function () { setOrder(o, { ready_at: new Date().toISOString() }); }));
    } else if (o.status === 'printed' || !money) {
      var add = button('btn small', 'Add to sheet', 'Puts this order on the next sheet, so it prints with the others', function () { add.disabled = true; requeueOrder(o); });
      add.setAttribute('aria-label', 'Add the order for ' + o.guest_name + ' to the next sheet');
      act.appendChild(add);
      var redo = button('btn small', 'Reprint now', one ? 'Prints 1 more copy of this magnet' : 'Prints this order again', function () { printAgain(o); });
      redo.setAttribute('aria-label', 'Reprint the order for ' + o.guest_name);
      act.appendChild(redo);
    }
    var li = el('li', 'order slim simple' + (waiting ? ' waiting' : '') + (act.children.length > 1 ? ' two' : '') + (money && !o.staff_made ? ' paying' : '') + (opened ? ' opened' : ''));
    var t = button('thumb' + (waiting ? '' : ' printed'), null, 'Open this order', open);
    t.setAttribute('aria-label', 'Open the order for ' + o.guest_name);
    var cv = document.createElement('canvas'); cv.width = cv.height = 132;
    if (first) photoThumb(first.path).then(function (pic) { drawFramed(cv, pic, framing(first), true); }).catch(function () { t.title = 'Photo could not load'; });
    t.appendChild(cv);
    if (count > 1) t.appendChild(el('span', null, 'x' + count));
    li.appendChild(t);
    var mid = el('div', 'slimwho');
    mid.addEventListener('click', open);
    var who = el('div', 'row');
    who.appendChild(el('strong', null, o.guest_name));
    who.appendChild(el('span', 'no', '#' + o.order_no));
    mid.appendChild(who);
    var size = one && count > 1 ? count + ' copies' : plural(count, 'magnet') + (o.order_photos.length > 1 && o.order_photos.length !== count ? ', ' + plural(o.order_photos.length, 'photo') : ''), at = lastPrinted(o);
    var line = el('div', 'row');
    line.appendChild(el('span', 'note', waiting ? size + (partly ? ', ' + leftIn(o) + ' left to print' : '') + (isBooth() || isHome() ? '' : ', ' + clock(when(o.created_at)))
      : 'Printed' + (at ? ' ' + clock(at) : '') + (count > 1 ? ', ' + size : '')));
    if (busy) line.appendChild(el('span', 'chip held', 'On another device'));
    if (money && !o.staff_made) {
      var cost = costOf(o), sum = cost != null ? C.money(cost) + ' ' : '';
      line.appendChild(o.paid_at ? el('span', 'chip ' + (o.square_payment_id ? 'paid online' : 'paid'), sum + (o.square_payment_id ? 'paid online' : 'paid'))
        : el('span', 'chip ' + (held ? 'held' : 'unpaid'), held ? 'Waiting for payment' : 'Not paid'));
    } else if (priced() && !isHome() && !o.staff_made && !o.paid_at) line.appendChild(el('span', 'chip unpaid', 'Not paid'));
    if (o.ready_at && o.status === 'printed' && !isBooth()) line.appendChild(el('span', 'chip ready', 'Ready, guest told'));
    if (o.note) line.appendChild(el('span', 'chip online', 'Note'));
    if (state.over && state.over[o.id]) line.appendChild(el('span', 'chip held', 'Over plan'));
    if (folds) {
      var more = button('rowmore', opened ? 'Close' : o.order_photos.length > 1 ? 'Photos' : 'More', '', function (e) { e.stopPropagation(); open(); });
      more.setAttribute('aria-expanded', String(opened)); more.setAttribute('aria-label', (opened ? 'Close' : 'Open') + ' the order for ' + o.guest_name);
      line.appendChild(more);
    }
    if (isHome()) line.appendChild(addLink(o, 'rowmore rowadd'));
    mid.appendChild(line);
    li.appendChild(mid);
    if (act.children.length) li.appendChild(act);
    if (opened) li.appendChild(orderPanel(o, held));
    return li;
  }
  /* Everything else about one order, opened under its row: every photo with its copies, and the less common buttons. */
  function orderPanel(o, held) {
    var box = el('div', 'orderpanel'), waiting = o.status === 'new', money = takesMoney(), acts = el('div', 'row');
    function add(cls, text, title, tap) { acts.appendChild(button('btn small' + cls, text, title, tap)); }
    if (o.contact) box.appendChild(el('p', 'note', o.contact));
    if (o.note) box.appendChild(el('p', 'guest-note', 'Note: ' + o.note));
    if (o.tip_amount > 0) box.appendChild(el('p', 'note', C.money(Number(o.tip_amount)) + ' tip.'));
    if (o.order_photos.length) {
      var thumbs = el('div', 'thumbs');
      o.order_photos.forEach(function (p) { thumbs.appendChild(photoTile(o, p, waiting)); });
      box.appendChild(thumbs);
      box.appendChild(el('p', 'note', 'Tap a photo to move it, print just that one, or change the name.'));
    }
    if (held) {
      box.appendChild(el('p', 'note', 'Prints once paid. Tap Mark paid when they pay you, or it starts by itself when they pay on their phone.'));
      add('', 'Print without payment', 'For when a payment did not go through: it goes into the print queue, still marked Not paid', function () { printUnpaid(o); });
      add(' danger', 'Remove, never paid', '', function () { removeUnpaid(o); });
      box.appendChild(acts);
      return box;
    }
    if (waiting && !o.order_photos.some(heldElsewhere)) add('', 'Mark as printed', 'Takes it off the sheet without printing', function () { markOrderPrinted(o); });
    /* the row shows one next step where customers pay, so printing again is in here */
    if (!waiting && money && !o.staff_made) {
      add('', 'Reprint now', '', function () { printAgain(o); });
      add('', 'Add to sheet', 'Prints it again with the others', function () { requeueOrder(o); });
    }
    if (!waiting && o.status === 'printed' && !isBooth() && !isHome() && !o.staff_made) {
      if (o.ready_at) add('', 'Not ready yet', '', function () { setOrder(o, { ready_at: null }); });
      else if (!money || owes(o)) add('', 'Tell the guest it is ready', "Their phone shows Ready", function () { setOrder(o, { ready_at: new Date().toISOString() }); });
      if (money && (!o.ready_at || owes(o))) add('', 'Picked up', '', function () { setOrder(o, { status: 'done' }); });
    }
    if (money && o.status === 'done') add('', 'Not picked up yet', '', function () { setOrder(o, { status: o.order_photos.every(function (p) { return p.printed_at; }) ? 'printed' : 'new' }); });
    if (money && o.paid_at && !o.square_payment_id) add('', 'Undo paid', '', function () { setOrder(o, { paid_at: null, paid_amount: null }); });
    add(' danger', 'Remove order', '', function () { removeOrder(o); });
    box.appendChild(acts);
    return box;
  }
  function printUnpaid(o) {
    if (!window.confirm('Print order #' + o.order_no + ' for ' + o.guest_name + ' before it is paid? It goes into the print queue and stays marked Not paid.')) return;
    setOrder(o, { pay_status: 'table' });
  }
  /* A printed order goes back on the next sheet: every copy of it prints again with the others. */
  async function requeueOrder(o) {
    var r = await sb.from('order_photos').update({ printed_at: null, claimed_at: null, claimed_by: null }).eq('order_id', o.id);
    if (lostSession(r.error)) return;
    if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); renderOrders(); return; }
    tell(o.guest_name + ' is on the next sheet.', 'good');
    setOrder(o, { status: 'new' });
  }
  /* Reset the magnets-claimed count: orders already in stop counting, and the count starts again at 0. */
  async function setPlanFrom(at) {
    var ev = state.event; if (!ev) return;
    var r = await sb.from('events').update({ plan_from: at }).eq('id', ev.id).select().single();
    if (lostSession(r.error)) return;
    if (r.error || !r.data) { tell('That did not save. Try again.', 'bad'); return; }
    state.event.plan_from = r.data.plan_from;
    renderOrders();
    tell(at ? 'Count reset. Orders from now on count toward the plan.' : 'Every order counts again.', 'good');
  }
  $('plan-reset').addEventListener('click', function () {
    var n = state.orders.length;
    if (!window.confirm('Reset the count to 0? The ' + plural(n, 'order') + ' already here stop counting toward the plan. Nothing is deleted, and they still print.')) return;
    setPlanFrom(new Date().toISOString());
  });
  $('plan-undo').addEventListener('click', function () { setPlanFrom(null); });
  /* One line per order for photo booth events: photo, number, name, where it stands, and the next step. */
  function slimRow(o) {
    var li = el('li', 'order slim' + (o.status === 'new' ? ' waiting' : '') + (state.fresh[o.id] ? ' fresh' : ''));
    var printed = o.order_photos.some(function (p) { return p.printed_at; });
    var count = o.order_photos.reduce(function (n, p) { return n + p.qty; }, 0), first = o.order_photos[0];
    var t = el('button', 'thumb' + (printed ? ' printed' : '')); t.type = 'button';
    t.title = 'Fix how this photo is framed'; t.setAttribute('aria-label', 'Fix photo for order ' + o.order_no);
    var cv = document.createElement('canvas'); cv.width = cv.height = 132;
    if (first) photoThumb(first.path).then(function (pic) { drawFramed(cv, pic, framing(first), true); }).catch(function () { t.title = 'Photo could not load'; });
    t.appendChild(cv);
    if (count > 1) t.appendChild(el('span', null, 'x' + count));
    if (first) t.addEventListener('click', function () { openFix(o, first); });
    li.appendChild(t);
    var mid = el('div', 'slimwho');
    var who = el('div', 'row');
    who.appendChild(el('span', 'no', '#' + o.order_no));
    who.appendChild(el('strong', null, o.guest_name));
    mid.appendChild(who);
    var tags = el('div', 'row');
    var busy = o.status === 'new' && o.order_photos.some(heldElsewhere);
    if (o.status === 'done') tags.appendChild(el('span', 'chip done', 'Picked up'));
    else if (o.ready_at) tags.appendChild(el('span', 'chip ready', 'Ready, guest told'));
    else if (o.status === 'printed') tags.appendChild(el('span', 'chip printed', 'Printed'));
    else tags.appendChild(el('span', 'chip ' + (busy ? 'held' : 'new'), busy ? 'Printing on another device' : printed ? 'Partly printed' : 'Waiting to print'));
    if (priced() && !o.staff_made && !o.paid_at) tags.appendChild(el('span', 'chip unpaid', 'Not paid'));
    if (o.note) tags.appendChild(el('span', 'chip online', 'Has a note'));
    if (state.over && state.over[o.id]) tags.appendChild(el('span', 'chip held', 'Over plan'));
    mid.appendChild(tags);
    li.appendChild(mid);
    var act = el('div', 'slimact');
    if (o.status === 'printed' && !o.ready_at) {
      var ready = el('button', 'btn small primary', 'Ready'); ready.type = 'button';
      ready.title = "Tells the guest's phone their magnet is ready";
      ready.addEventListener('click', function () { setOrder(o, { ready_at: new Date().toISOString() }); });
      act.appendChild(ready);
    }
    /* one next step per row keeps the name readable on a phone; everything else is under the dots */
    if (o.status === 'printed' && o.ready_at) {
      var done = el('button', 'btn small primary', 'Picked up'); done.type = 'button';
      done.addEventListener('click', function () { setOrder(o, { status: 'done' }); });
      act.appendChild(done);
    }
    var more = el('button', 'btn small dots', '\u2022\u2022\u2022'); more.type = 'button';
    more.title = 'More: print again, fix the photo, undo';
    more.setAttribute('aria-label', 'More for order ' + o.order_no);
    more.addEventListener('click', function () { state.open[o.id] = true; renderOrders(); });
    act.appendChild(more);
    li.appendChild(act);
    return li;
  }
  $('ready-all').addEventListener('click', async function () {
    var ids = state.orders.filter(function (o) { return o.status === 'printed' && !o.ready_at; }).map(function (o) { return o.id; });
    if (!ids.length) return;
    if (!window.confirm(ids.length === 1 ? 'Tell 1 guest their magnet is ready for pickup?' : 'Tell ' + ids.length + ' guests their magnets are ready for pickup? Their phones will show Ready.')) return;
    var btn = this; btn.disabled = true;
    var r = await sb.from('orders').update({ ready_at: new Date().toISOString() }).in('id', ids);
    btn.disabled = false;
    if (lostSession(r.error)) return;
    if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); return; }
    loadOrders();
  });
  /* ---------- end-of-night summary ---------- */
  var printLog = [];
  async function loadPrintLog() {
    var ev = state.event; if (!ev) return;
    var r = await sb.from('print_log').select('sheets, magnets').eq('event_id', ev.id);
    if (!r.error && state.event && state.event.id === ev.id) { printLog = r.data || []; renderSummary(); }
  }
  function summaryData() {
    var d = { orders: 0, guestOrders: 0, staffOrders: 0, magnets: 0, staffMagnets: 0, pickedUp: 0,
      online: 0, onlineN: 0, tips: 0, table: 0, tableN: 0, owed: 0, unpaid: [], waiting: [], notPicked: [] };
    var priced = state.event.show_prices !== false;
    state.orders.forEach(function (o) {
      var n = o.order_photos.reduce(function (t, p) { return t + p.qty; }, 0);
      d.orders++; d.magnets += n;
      if (o.staff_made) { d.staffOrders++; d.staffMagnets += n; } else d.guestOrders++;
      if (o.status === 'done') d.pickedUp++; else d.notPicked.push(o);
      if (o.paid_at) {
        var amt = Number(o.paid_amount) || 0;
        if (o.square_payment_id) { d.online += amt; d.onlineN++; d.tips += Number(o.tip_amount) || 0; }
        else { d.table += amt; d.tableN++; }
      } else if (priced && !o.staff_made) {
        if (awaitingPay(o)) d.waiting.push(o);
        else { d.unpaid.push(o); d.owed += C.priceFor(n) || 0; }
      }
    });
    d.sheets = printLog.reduce(function (t, r) { return t + (r.sheets || 0); }, 0);
    d.printRuns = printLog.length;
    d.priced = priced;
    return d;
  }
  function who(o) { return '#' + o.order_no + ' ' + o.guest_name; }
  function renderSummary() {
    if (!state.event || !$('sum-fold').open) return;
    var d = summaryData(), dl = $('sum-list'), lists = $('sum-lists');
    dl.replaceChildren(); lists.replaceChildren();
    function row(k, v) { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v)); }
    row('Orders', d.orders + (d.staffOrders ? ' (' + d.staffOrders + ' staff)' : ''));
    row('Magnets', String(d.magnets));
    row('Picked up', d.pickedUp + ' of ' + d.orders);
    row('Paper used', plural(d.sheets, 'sheet') + (d.printRuns ? ', including reprints' : ''));
    if (d.priced) {
      row('Paid online', C.money(d.online) + ' (' + plural(d.onlineN, 'order') + ')' + (d.tips ? ', includes ' + C.money(d.tips) + ' in tips' : ''));
      row('Paid at the table', C.money(d.table) + ' (' + plural(d.tableN, 'order') + ')');
      row('Total taken', C.money(d.online + d.table));
      row('Still owed', d.unpaid.length ? C.money(d.owed) + ' (' + plural(d.unpaid.length, 'order') + ')' : 'Nothing');
    }
    function list(title, arr, extra) {
      if (!arr.length) return;
      lists.appendChild(el('p', 'note', title));
      var ul = el('ul', 'sumlist');
      arr.forEach(function (o) { ul.appendChild(el('li', null, who(o) + (extra ? extra(o) : ''))); });
      lists.appendChild(ul);
    }
    list('Not paid yet:', d.unpaid, function (o) { var n = o.order_photos.reduce(function (t, p) { return t + p.qty; }, 0); var c = C.priceFor(n); return c != null ? ', ' + C.money(c) : ''; });
    list('Started paying online but never finished:', d.waiting);
    list('Not picked up yet:', d.notPicked, function (o) { return o.ready_at ? ' (ready)' : ''; });
  }
  function summaryText() {
    var d = summaryData(), lines = [state.event.name + ' summary, ' + new Date().toLocaleDateString()];
    lines.push('Orders: ' + d.orders + (d.staffOrders ? ' (' + d.staffOrders + ' staff)' : ''), 'Magnets: ' + d.magnets,
      'Picked up: ' + d.pickedUp + ' of ' + d.orders, 'Paper used: ' + plural(d.sheets, 'sheet'));
    if (d.priced) {
      lines.push('Paid online: ' + C.money(d.online) + ' (' + plural(d.onlineN, 'order') + ')' + (d.tips ? ', includes ' + C.money(d.tips) + ' in tips' : ''),
        'Paid at the table: ' + C.money(d.table) + ' (' + plural(d.tableN, 'order') + ')',
        'Total taken: ' + C.money(d.online + d.table),
        'Still owed: ' + (d.unpaid.length ? C.money(d.owed) + ' (' + d.unpaid.map(who).join(', ') + ')' : 'nothing'));
    }
    if (d.notPicked.length) lines.push('Not picked up: ' + d.notPicked.map(who).join(', '));
    return lines.join('\n');
  }
  $('sum-fold').addEventListener('toggle', function () { if (this.open) { renderSummary(); loadPrintLog(); } });
  $('sum-copy').addEventListener('click', async function () {
    var text = summaryText();
    try { await navigator.clipboard.writeText(text); note('sum-msg', 'Copied. Paste it into a text or your notes.', 'good'); }
    catch (err) {
      try { if (navigator.share) { await navigator.share({ text: text }); return; } } catch (e) {}
      note('sum-msg', 'Copying is blocked here. Long-press the numbers above to copy them instead.', 'bad');
    }
  });

  /* ---------- staff logins ---------- */
  async function loadStaff() {
    var r = await sb.functions.invoke('staff-admin', { body: { action: 'list' } });
    var ul = $('staff-list'); ul.replaceChildren();
    if (r.error || !r.data || !r.data.staff) { note('staff-msg', 'Could not load the staff list.', 'bad'); return; }
    r.data.staff.forEach(function (s) {
      var li = el('li');
      li.appendChild(el('span', null, s.email + (s.me ? ' (you)' : '')));
      if (!s.me) {
        var b = el('button', 'btn small' + (s.has_login ? '' : ' primary'), s.has_login ? 'Reset password' : 'Create login'); b.type = 'button';
        b.addEventListener('click', function () { staffLogin(s.email, b); });
        li.appendChild(b);
      }
      ul.appendChild(li);
    });
  }
  async function staffLogin(email, btn) {
    if (btn) btn.disabled = true;
    note('staff-msg', 'Setting it up.');
    var r = await sb.functions.invoke('staff-admin', { body: { action: 'login', email: email } });
    if (btn) btn.disabled = false;
    if (r.error || !r.data || !r.data.password) { note('staff-msg', 'That did not work. Check the email and try again.', 'bad'); return; }
    $('staff-temp-text').textContent = 'Temporary password for ' + email + ':';
    $('staff-temp-pass').textContent = r.data.password;
    $('staff-temp').hidden = false;
    note('staff-msg', 'They sign in at sona-events.vercel.app/admin with their email and this password.', 'good');
    loadStaff();
  }
  $('staff-add-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var email = $('staff-add-email').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { note('staff-msg', 'Type a full email address.', 'bad'); return; }
    $('staff-add-email').value = '';
    await staffLogin(email, null);
  });
  $('pass-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var p = $('pass-new').value;
    if (p.length < 8) { note('staff-msg', 'Use at least 8 characters.', 'bad'); return; }
    var r = await sb.auth.updateUser({ password: p });
    $('pass-new').value = '';
    if (lostSession(r.error)) return;
    note('staff-msg', r.error ? 'The password did not change. Try again.' : 'Password changed. Use it next time you sign in.', r.error ? 'bad' : 'good');
  });

  async function setCopies(p, n) {
    n = Math.max(1, Math.min(100, n));   /* guests can pick up to 10; staff can go past that */
    var r = await sb.from('order_photos').update({ qty: n }).eq('id', p.id).is('printed_at', null);
    if (lostSession(r.error)) return;
    if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); return; }
    loadOrders();
  }
  async function removeUnpaid(o) {
    if (!window.confirm('Remove order #' + o.order_no + ' for ' + o.guest_name + '? They have not paid, and their photos will be deleted.')) return;
    if (o.paid_at || o.order_photos.some(function (p) { return p.printed_at; })) return;
    var paths = o.order_photos.map(function (p) { return p.path; }).filter(Boolean);
    var r = await sb.from('orders').delete().eq('id', o.id).is('paid_at', null);
    if (lostSession(r.error)) return;
    if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); return; }
    if (paths.length) sb.storage.from('uploads').remove(paths).then(function () {}, function () {});
    note('queue-msg', 'Order #' + o.order_no + ' removed.');
    loadOrders();
  }
  async function setOrder(o, patch) {
    var r = await sb.from('orders').update(patch).eq('id', o.id);
    if (lostSession(r.error)) return;
    if (r.error) { note('queue-msg', 'That did not save. Try again.', 'bad'); return; }
    loadOrders();
  }

  /* ---------- fix how a guest framed a photo ---------- */
  var fixEditor = C.attachEditor($('fix-canvas'), function () { return state.fixing ? state.fixing.item : null; }, function () { fixButtons(); }, function () { return state.overlay; }, function () { return state.fixTarget; });
  state.fixTarget = 'photo';
  /* the overlay on this one photo: move it, resize it, or take it off */
  function fixOv() {
    var it = state.fixing && state.fixing.item, on = !!state.overlay;
    var off = !!(it && it.ovOff), ovMode = on && !off && state.fixTarget === 'overlay';
    $('fix-move').hidden = !on || off;
    $('fix-move-photo').setAttribute('aria-pressed', String(!ovMode));
    $('fix-move-ov').setAttribute('aria-pressed', String(ovMode));
    $('fix-ov-off').hidden = !on;
    $('fix-ov-off').textContent = off ? 'Add the overlay back' : 'Remove the overlay from this photo';
    $('fix-ov-off').className = 'btn small' + (off ? ' primary' : '');
    $('fix-ov-tools').hidden = !ovMode;
    if (!it || !on) return;
    var s = it.os != null && isFinite(it.os) ? it.os : state.overlay.scale;
    $('fix-ov-size').value = s;
    $('fix-ov-smaller').disabled = s <= 0.101; $('fix-ov-bigger').disabled = s >= 1.999;
    $('fix-ov-reset').disabled = it.os == null;
  }
  function fixOvSize(s) {
    var it = state.fixing && state.fixing.item; if (!it || !state.overlay) return;
    C.ownOverlay(it, state.overlay); it.os = C.clamp(s, 0.1, 2);
    fixEditor.draw(); fixButtons();
  }
  function fixTarget(t) { state.fixTarget = t === 'overlay' && state.overlay ? 'overlay' : 'photo'; fixEditor.draw(); fixButtons(); }
  $('fix-move-photo').addEventListener('click', function () { fixTarget('photo'); });
  $('fix-move-ov').addEventListener('click', function () { fixTarget('overlay'); });
  $('fix-ov-off').addEventListener('click', function () {
    var it = state.fixing && state.fixing.item; if (!it) return;
    it.ovOff = !it.ovOff; if (it.ovOff) state.fixTarget = 'photo';
    fixEditor.draw(); fixButtons();
  });
  $('fix-ov-size').addEventListener('input', function () { fixOvSize(parseFloat(this.value) || 1); });
  $('fix-ov-bigger').addEventListener('click', function () { var it = state.fixing && state.fixing.item; if (it) fixOvSize((it.os != null ? it.os : state.overlay.scale) * 1.15); });
  $('fix-ov-smaller').addEventListener('click', function () { var it = state.fixing && state.fixing.item; if (it) fixOvSize((it.os != null ? it.os : state.overlay.scale) / 1.15); });
  $('fix-ov-reset').addEventListener('click', function () {
    var it = state.fixing && state.fixing.item; if (!it) return;
    it.os = null; it.ox = null; it.oy = null; fixEditor.draw(); fixButtons();
  });
  function fixButtons() {
    var it = state.fixing && state.fixing.item; if (!it) return;
    fixOv();
    var z = C.getZoom(it), max = C.zoomMax(it);
    $('fix-out').disabled = z <= 1.001; $('fix-in').disabled = z >= max - 0.001;
    $('fix-zoom').max = max; $('fix-zoom').value = z;
    $('fix-fill').setAttribute('aria-pressed', String(!it.fit));
    $('fix-fit').setAttribute('aria-pressed', String(!!it.fit));
    /* a fitted photo zooms too, as far as the point where its white bars are gone */
    $('fix-tools').hidden = state.fixTarget === 'overlay' && !it.ovOff && !!state.overlay || (!!it.fit && C.fitMax(it) < 1.03);
    $('fix-legend').textContent = state.fixTarget === 'overlay' && state.overlay && !it.ovOff ? 'Drag the overlay to move it. It snaps to the centre lines. Use the slider to resize it.'
      : !it.fit ? 'Drag to move. This is the front of the magnet, exactly as it will look.'
      : z <= 1.005 ? 'The whole photo sits on the front of the magnet with white filling the rest. Nothing is cut off. Zoom in a little to shrink the white.'
      : 'Zoomed in: the white is smaller and a little is trimmed off the ends. Drag to choose which part shows.';
  }
  function fixMode(fit) {
    var it = state.fixing && state.fixing.item; if (!it) return;
    it.fit = fit; fixEditor.draw(); fixButtons();
  }
  $('fix-fill').addEventListener('click', function () { fixMode(false); });
  $('fix-fit').addEventListener('click', function () { fixMode(true); });
  function closeFix() { state.fixing = null; $('fix').hidden = true; }
  /* reprinting uses the framing that is saved, so changes made here have to be saved first */
  function fixKey(it) { return [it.zoom, it.cx, it.cy, !!it.fit, it.fz, it.fx, it.fy, it.os, it.ox, it.oy, !!it.ovOff].map(function (v) { return typeof v === 'number' ? v.toFixed(4) : String(v); }).join('|'); }
  function fixUnsaved() {
    var fx = state.fixing;
    if (!fx || !fx.saved || fixKey(fx.item) === fx.saved) return false;
    note('fix-reprint-note', 'You changed how this photo is framed. Tap Save first, then open it again to reprint.', 'bad');
    return true;
  }
  $('fix-print').addEventListener('click', function () {
    var fx = state.fixing; if (!fx || fixUnsaved()) return;
    var order = fx.order, photo = fx.photo;
    closeFix();
    makeSheets('photo', order, photo);
    var card = $('print-card'); if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('fix-requeue').addEventListener('click', async function () {
    var fx = state.fixing; if (!fx || fixUnsaved()) return;
    var order = fx.order, photo = fx.photo, btn = this;
    btn.disabled = true;
    var r = await sb.from('order_photos').update({ printed_at: null, claimed_at: null, claimed_by: null }).eq('id', photo.id);
    btn.disabled = false;
    if (lostSession(r.error)) return;
    if (r.error) { note('fix-reprint-note', 'That did not save. Try again.', 'bad'); return; }
    closeFix();
    note('queue-msg', 'That photo from order #' + order.order_no + ' is back in the print queue. It prints with the next sheet.');
    if (order.status !== 'new') setOrder(order, { status: 'new' }); else loadOrders();
  });
  /* Simple layout: the photo screen is also where an order's copies and name are changed, or the order removed. */
  function fixDeleteUi() {
    var fx = state.fixing, n = fx ? fx.order.order_photos.length : 0;
    $('fix-delete').hidden = !fx || n < 2 || heldElsewhere(fx.photo);
    if (!$('fix-delete').hidden) $('fix-delete-note').textContent = 'Takes this photo out of the order (' + plural(n, 'photo') + ' now). It will not print.';
  }
  $('fix-delete-photo').addEventListener('click', function () {
    var fx = state.fixing; if (fx) deletePhoto(fx.order, fx.photo, true);
  });
  /* One photo out of an order with several, after a clear question. The order keeps at least one photo. */
  async function deletePhoto(o, p, fromFix) {
    if (o.order_photos.length < 2) return;
    var all = o.order_photos, at = all.indexOf(p);
    var say = 'Delete photo ' + (at + 1) + ' of ' + all.length + ' from order #' + o.order_no + ' for ' + o.guest_name +
      (p.qty > 1 ? ' (' + p.qty + ' copies)' : '') + '?\n\n' + (p.printed_at ? 'It has already been printed. ' : 'It will not print. ') +
      (o.paid_at ? 'The order is paid; nothing is refunded. ' : '') + 'The photo is deleted for good.';
    if (!window.confirm(say)) return;
    var r = await sb.from('order_photos').delete().eq('id', p.id).select('id');
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error || (r.data && !r.data.length)) { note(fromFix ? 'fix-msg' : 'queue-msg', 'That photo could not be deleted. Try again.', 'bad'); return; }
    if (p.path) sb.storage.from('uploads').remove([p.path]).then(function () {}, function () {});
    o.order_photos = all.filter(function (x) { return x !== p; });
    /* nothing left to print in it: it belongs under Printed */
    if (o.status === 'new' && o.order_photos.every(function (x) { return x.printed_at; })) await setOrder(o, { status: 'printed' });
    tell('Photo deleted from order #' + o.order_no + '. ' + plural(o.order_photos.length, 'photo') + ' left.', 'good');
    if (fromFix && state.fixing && state.fixing.order.id === o.id) {
      /* on to the photo that took its place, so the order can be gone through without backing out */
      var next = o.order_photos[Math.min(at, o.order_photos.length - 1)];
      closeFix(); openFix(o, next);
    }
    loadOrders();
  }
  function fixOrderUi() {
    var fx = state.fixing, box = $('fix-order');
    fixDeleteUi();
    box.hidden = !fx || !simpleOn();
    if (box.hidden) return;
    var o = fx.order, p = fx.photo, open = o.status === 'new' && !p.printed_at && !heldElsewhere(p);
    $('fix-note').hidden = !o.note; $('fix-note').textContent = o.note ? 'Note: ' + o.note : '';
    $('fix-copies').hidden = !open;
    $('fix-copies-n').textContent = String(p.qty);
    $('fix-copies-less').disabled = p.qty <= 1; $('fix-copies-more').disabled = p.qty >= 100;
    if (document.activeElement !== $('fix-name')) $('fix-name').value = o.guest_name;
    $('fix-remove').hidden = false;
    $('fix-skip').hidden = o.status !== 'new' || o.order_photos.some(heldElsewhere);
  }
  /* off the sheet without printing: for an order added back by mistake, or one already made another way */
  $('fix-skip').addEventListener('click', async function () {
    var fx = state.fixing; if (!fx) return;
    markOrderPrinted(fx.order, 'fix-order-msg');
  });
  async function markOrderPrinted(o, msgId) {
    var r = await sb.from('order_photos').update({ printed_at: new Date().toISOString(), claimed_at: null, claimed_by: null }).eq('order_id', o.id);
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error) { note(msgId || 'queue-msg', 'That did not save. Try again.', 'bad'); return; }
    closeFix(); delete state.open[o.id];
    tell(o.guest_name + ' is off the sheet and under Printed.', 'good');
    setOrder(o, { status: 'printed' });
  }
  async function fixCopies(by) {
    var fx = state.fixing; if (!fx || fx.copying) return;
    var n = Math.max(1, Math.min(100, fx.photo.qty + by)); if (n === fx.photo.qty) return;
    fx.copying = true;
    var r = await sb.from('order_photos').update({ qty: n }).eq('id', fx.photo.id).is('printed_at', null);
    fx.copying = false;
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error) { note('fix-order-msg', 'That did not save. Try again.', 'bad'); return; }
    fx.photo.qty = n;
    note('fix-order-msg', plural(n, 'copy').replace('copys', 'copies') + ' will print.', 'good');
    if (state.fixing === fx) fixOrderUi();
    loadOrders();
  }
  $('fix-copies-less').addEventListener('click', function () { fixCopies(-1); });
  $('fix-copies-more').addEventListener('click', function () { fixCopies(1); });
  async function fixRename() {
    var fx = state.fixing; if (!fx) return;
    var name = $('fix-name').value.trim().slice(0, 60);
    if (!name) { note('fix-order-msg', 'Type a name first.', 'bad'); return; }
    if (name === fx.order.guest_name) { note('fix-order-msg', 'That is already the name.'); return; }
    var r = await sb.from('orders').update({ guest_name: name }).eq('id', fx.order.id);
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error) { note('fix-order-msg', 'That did not save. Try again.', 'bad'); return; }
    fx.order.guest_name = name;
    if (state.fixing === fx) $('fix-title').textContent = 'Order for ' + name;
    note('fix-order-msg', 'Name saved.', 'good');
    loadOrders();
  }
  $('fix-name-save').addEventListener('click', fixRename);
  $('fix-name').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); fixRename(); } });
  $('fix-remove').addEventListener('click', function () {
    var fx = state.fixing; if (fx) removeOrder(fx.order, 'fix-order-msg');
  });
  /* Remove any order for good (test orders, duplicates, mistakes), after a clear question first. */
  async function removeOrder(o, msgId) {
    var n = magnetsIn(o), printed = o.order_photos.some(function (p) { return p.printed_at; });
    var why = [printed ? 'It has already been printed.' : 'It has not been printed yet.'];
    if (o.paid_at) why.push('It is marked paid' + (o.paid_amount != null ? ' (' + C.money(Number(o.paid_amount)) + ')' : '') + (o.square_payment_id ? '. The payment stays in Square, so refund it there if you need to.' : '.'));
    if (!window.confirm('Remove order #' + o.order_no + ' for ' + o.guest_name + ' (' + plural(n, 'magnet') + ') for good?\n\n' + why.join(' ') +
      (printed ? ' Its photos are deleted and it leaves the order list.' : ' Its photos are deleted and it will not print.') + ' This cannot be undone.')) return;
    var paths = o.order_photos.map(function (p) { return p.path; }).filter(Boolean);
    var r = await sb.from('orders').delete().eq('id', o.id).select('id');
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error || (r.data && !r.data.length)) { note(msgId || 'queue-msg', 'That order could not be removed. Try again.', 'bad'); return; }
    if (paths.length) sb.storage.from('uploads').remove(paths).then(function () {}, function () {});
    if (state.fixing && state.fixing.order.id === o.id) closeFix();
    delete state.open[o.id];
    tell('Order #' + o.order_no + ' for ' + o.guest_name + ' was removed.');
    loadOrders();
  }
  async function openFix(order, photo) {
    note('fix-msg', ''); note('fix-order-msg', '');
    var all = order.order_photos, at = all.indexOf(photo);
    $('fix-who').textContent = 'Order #' + order.order_no + ' for ' + order.guest_name + (all.length > 1 ? ', photo ' + (at + 1) + ' of ' + all.length : '') + '.' +
      (photo.printed_at ? ' Already printed, so reprint it below after saving.' : '') + ' Each photo is stored the moment you save it.';
    $('fix-title').textContent = 'Fix this photo';
    if (simpleOn()) {
      $('fix-title').textContent = 'Order for ' + order.guest_name;
      $('fix-who').textContent = (all.length > 1 ? 'Photo ' + (at + 1) + ' of ' + all.length + '. ' : '') + 'Drag the photo to move it, then tap Save.' + (photo.printed_at ? ' Already printed, so reprint it below after saving.' : '');
    }
    /* reprint just this one: a magnet that came out wrong does not need the whole order again */
    $('fix-print').textContent = photo.printed_at ? 'Print 1 copy of this photo now' : 'Print just this photo now';
    $('fix-requeue').hidden = !(photo.printed_at && order.status !== 'done');
    $('fix-reprint-title').textContent = photo.printed_at ? 'Need this one again?' : 'Print only this one?';
    note('fix-reprint-note', photo.printed_at ? 'Now: it prints by itself on a sheet.' + (order.status !== 'done' ? ' Next sheet: it waits and prints with other orders, which saves paper.' : '') : 'It prints by itself on a sheet, without waiting for the rest.');
    /* going through a big order: save this one and open the next without leaving the window */
    var more = at >= 0 && at < all.length - 1;
    $('fix-next').hidden = !more;
    $('fix-save').textContent = all.length > 1 ? 'Save and close' : 'Save';
    $('fix-save').className = 'btn' + (more ? ' small' : ' primary');
    try {
      var pic = await photoPic(photo.path), f = framing(photo);
      state.fixing = { order: order, photo: photo, item: { img: pic.img, iw: pic.iw, ih: pic.ih, zoom: f.zoom, cx: f.cx, cy: f.cy, fit: f.fit, fz: f.fz, fx: f.fx, fy: f.fy, os: f.os, ox: f.ox, oy: f.oy, ovOff: f.ovOff } };
      C.normalize(state.fixing.item); C.normalizeFit(state.fixing.item);
      state.fixing.saved = fixKey(state.fixing.item);
      state.fixTarget = 'photo';
      $('fix').hidden = false;
      fixEditor.draw(); fixButtons(); fixOrderUi();
    } catch (err) { note('queue-msg', 'That photo could not be opened. Check the connection and try again.', 'bad'); }
  }
  /* dir is +1 or -1. A fitted photo has a short zoom range, so it moves in quarters of that range. */
  function fixZoom(dir) {
    var it = state.fixing && state.fixing.item; if (!it) return;
    var step = it.fit ? Math.max(0.02, (C.zoomMax(it) - 1) / 4) : 0.25;
    C.setZoom(it, Math.round((C.getZoom(it) + dir * step) * 100) / 100);
    fixEditor.draw(); fixButtons();
  }
  $('fix-zoom').addEventListener('input', function () {
    var it = state.fixing && state.fixing.item; if (!it) return;
    C.setZoom(it, parseFloat(this.value) || 1);
    fixEditor.draw(); fixButtons();
  });
  $('fix-in').addEventListener('click', function () { fixZoom(1); });
  $('fix-out').addEventListener('click', function () { fixZoom(-1); });
  $('fix-reset').addEventListener('click', function () {
    var it = state.fixing && state.fixing.item; if (!it) return;
    if (it.fit) { it.fz = 1; it.fx = 0.5; it.fy = 0.5; C.normalizeFit(it); }
    else { it.zoom = 1; it.cx = 0.5; it.cy = 0.5; C.normalize(it); }
    fixEditor.draw(); fixButtons();
  });
  $('fix-cancel').addEventListener('click', closeFix);
  $('fix').addEventListener('click', function (e) { if (e.target === this) closeFix(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.fixing) closeFix(); });
  async function saveFix(goNext) {
    var fx = state.fixing; if (!fx || fx.saving) return;
    var it = fx.item; fx.saving = true;
    $('fix-save').disabled = true; $('fix-next').disabled = true; note('fix-msg', 'Saving.');
    var row = { crop_zoom: it.zoom, crop_x: it.cx, crop_y: it.cy, crop_fit: !!it.fit, fit_zoom: it.fz || 1, fit_x: it.fx == null ? 0.5 : it.fx, fit_y: it.fy == null ? 0.5 : it.fy };
    if (state.overlay) {
      row.ov_off = !!it.ovOff;
      row.ov_scale = it.os == null ? null : Math.round(it.os * 10000) / 10000;
      row.ov_x = it.os == null || it.ox == null ? null : Math.round(it.ox * 10000) / 10000;
      row.ov_y = it.os == null || it.oy == null ? null : Math.round(it.oy * 10000) / 10000;
    }
    var r = await sb.from('order_photos').update(row).eq('id', fx.photo.id);
    fx.saving = false; $('fix-save').disabled = false; $('fix-next').disabled = false;
    if (lostSession(r.error)) { closeFix(); return; }
    if (r.error) { note('fix-msg', 'That did not save, so it is still open here. Check the connection and press save again.', 'bad'); return; }
    var orderId = fx.order.id, at = fx.order.order_photos.indexOf(fx.photo);
    discardPending();
    if (!goNext) closeFix();
    await loadOrders();
    if (!goNext) return;
    /* open the photo after the one just saved, from the freshly loaded order */
    var order = state.orders.filter(function (o) { return o.id === orderId; })[0];
    var next = order && order.order_photos[at + 1];
    if (!next) { closeFix(); return; }
    await openFix(order, next);
    note('fix-msg', 'Saved. Now photo ' + (at + 2) + ' of ' + order.order_photos.length + '.', 'good');
  }
  $('fix-save').addEventListener('click', function () { saveFix(false); });
  $('fix-next').addEventListener('click', function () { saveFix(true); });

  /* ---------- overlay: a picture printed on top of every magnet ---------- */
  var ov = null, ovSample = null;   /* ov is the copy being edited; state.overlay is the saved one */
  function decodeBlob(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () { resolve({ img: img, iw: img.naturalWidth, ih: img.naturalHeight }); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('DECODE')); };
      img.src = url;
    });
  }
  function samplePhoto() {
    var c = document.createElement('canvas'); c.width = c.height = 600;
    var g = c.getContext('2d'), sky = g.createLinearGradient(0, 0, 0, 600);
    sky.addColorStop(0, '#BFE3E4'); sky.addColorStop(1, '#FBD3DC');
    g.fillStyle = sky; g.fillRect(0, 0, 600, 600);
    g.fillStyle = '#F6BC2F'; g.beginPath(); g.arc(440, 170, 70, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#5CA3A7'; g.beginPath(); g.moveTo(0, 600); g.lineTo(0, 430);
    g.quadraticCurveTo(170, 330, 330, 440); g.quadraticCurveTo(470, 520, 600, 400); g.lineTo(600, 600); g.fill();
    return { img: c, iw: 600, ih: 600, zoom: 1, cx: 0.5, cy: 0.5 };
  }
  function drawOv() {
    var cv = $('ov-canvas'), g = cv.getContext('2d'), n = cv.width;
    if (!ovSample) ovSample = samplePhoto();
    g.clearRect(0, 0, n, n);
    C.drawFront(g, ovSample, ov, n);
    C.drawGuides(g, n, ov.cx, ov.cy);
  }
  function renderOverlay() {
    var has = !!ov;
    $('ov-canvas').hidden = !has; $('ov-tools').hidden = !has;
    $('ov-save').hidden = !(has && ov.dirty);
    $('ov-undo').hidden = !(has && ov.dirty);
    $('ov-remove').hidden = !(state.event && state.event.overlay_path);
    $('ov-file-label').textContent = has ? 'Use a different overlay' : 'Import an overlay';
    $('ov-file-label').className = 'btn small' + (has ? '' : ' primary');
    if (has) { $('ov-size').value = ov.scale; drawOv(); }
  }
  function editCopy() {
    var s = state.overlay;
    ov = s ? { img: s.img, iw: s.iw, ih: s.ih, scale: s.scale, cx: s.cx, cy: s.cy, blob: null, dirty: false } : null;
  }
  /* The thumbnails, the fix window and the sheets all draw the saved overlay. */
  function overlayChanged() {
    discardPending();
    if (state.known) renderOrders();
  }
  async function loadOverlay(ev) {
    state.overlay = null; ov = null; note('ov-msg', ''); renderOverlay();
    if (!ev.overlay_path) return;
    try {
      var r = await sb.storage.from('overlays').download(ev.overlay_path);
      if (r.error) throw r.error;
      var pic = await decodeBlob(r.data);
      if (!state.event || state.event.id !== ev.id) return;
      state.overlay = {
        img: pic.img, iw: pic.iw, ih: pic.ih, scale: Number(ev.overlay_scale) || 1,
        cx: ev.overlay_x == null ? 0.5 : Number(ev.overlay_x), cy: ev.overlay_y == null ? 0.5 : Number(ev.overlay_y)
      };
      editCopy(); renderOverlay(); overlayChanged();
    } catch (err) {
      if (!lostSession(err)) note('ov-msg', 'The overlay could not load. Check the connection, then go back and open the event again.', 'bad');
    }
  }
  function ovTouched() { ov.dirty = true; note('ov-msg', 'Not saved yet. Press Save overlay when it looks right.'); renderOverlay(); }
  /* A frame-style overlay (a solid border all the way round, see-through in the middle) often comes with a thin
     empty margin outside the border. Returns the picture cropped to the border, or null if it is not that kind. */
  function trimFrame(c) {
    try {
      var w = c.width, h = c.height, d = c.getContext('2d').getImageData(0, 0, w, h).data;
      var cols = new Uint32Array(w), rows = new Uint32Array(h), x, y;
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 200) { cols[x]++; rows[y]++; }
      var x0 = 0, x1 = w - 1, y0 = 0, y1 = h - 1;
      while (x0 < w && cols[x0] < h * 0.5) x0++;
      while (x1 > x0 && cols[x1] < h * 0.5) x1--;
      while (y0 < h && rows[y0] < w * 0.5) y0++;
      while (y1 > y0 && rows[y1] < w * 0.5) y1--;
      /* a border on all four sides, each close to the edge, with something to trim */
      if (x0 >= w || y0 >= h) return null;
      if (x0 > w * 0.1 || w - 1 - x1 > w * 0.1 || y0 > h * 0.1 || h - 1 - y1 > h * 0.1) return null;
      if (!x0 && !y0 && x1 === w - 1 && y1 === h - 1) return null;
      /* and see-through in the middle */
      if (d[((h >> 1) * w + (w >> 1)) * 4 + 3] > 40) return null;
      var out = document.createElement('canvas'); out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
      out.getContext('2d').drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      return out;
    } catch (err) { return null; }
  }
  $('ov-file').addEventListener('change', async function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f || !state.event) return;
    if (!/^image\/(png|webp|jpeg)$/.test(f.type)) { note('ov-msg', 'That file type does not work as an overlay. Use a PNG picture. In Canva, download as PNG with Transparent background ticked.', 'bad'); return; }
    try {
      var pic = await decodeBlob(f), k = Math.min(1, 1600 / Math.max(pic.iw, pic.ih));
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(pic.iw * k)); c.height = Math.max(1, Math.round(pic.ih * k));
      c.getContext('2d').drawImage(pic.img, 0, 0, c.width, c.height);
      /* a photo frame with an empty margin around it: trim the margin, so the frame itself runs to the edge of the magnet */
      var framed = trimFrame(c);
      if (framed) c = framed;
      /* does any of it let the photo show through? */
      var t = document.createElement('canvas'); t.width = t.height = 48;
      var tg = t.getContext('2d'); tg.drawImage(c, 0, 0, 48, 48);
      var px = tg.getImageData(0, 0, 48, 48).data, clear = false;
      for (var i = 3; i < px.length; i += 4) if (px[i] < 245) { clear = true; break; }
      var blob = await new Promise(function (resolve) { c.toBlob(resolve, 'image/png'); });
      if (!blob) throw new Error('ENCODE');
      ov = { img: c, iw: c.width, ih: c.height, scale: 1, cx: 0.5, cy: 0.5, blob: blob, dirty: true };
      renderOverlay();
      note('ov-msg', clear && framed ? 'This is a frame, so it is fitted edge to edge on the front. Press Save overlay.'
        : clear ? 'Drag it into place and set the size, then press Save overlay.'
        : 'This picture has no see-through areas, so it covers the photo wherever it sits. Shrink it into a corner, or import a PNG with a transparent background. Not saved yet.', clear ? '' : 'bad');
    } catch (err) { note('ov-msg', 'That picture could not be opened. Try a PNG file.', 'bad'); }
  });
  $('ov-test').addEventListener('change', async function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    try {
      var pic = await C.loadPhoto(f);
      ovSample = { img: pic.img, iw: pic.iw, ih: pic.ih, zoom: 1, cx: 0.5, cy: 0.5 };
      C.normalize(ovSample); if (ov) drawOv();
    } catch (err) { note('ov-msg', 'That photo could not be opened. Try another one.', 'bad'); }
  });
  $('ov-size').addEventListener('input', function () { if (!ov) return; ov.scale = C.clamp(parseFloat(this.value) || 1, 0.1, 2); ovTouched(); });
  $('ov-fit').addEventListener('click', function () { if (!ov) return; ov.scale = 1; ov.cx = 0.5; ov.cy = 0.5; ovTouched(); });
  $('ov-centre').addEventListener('click', function () { if (!ov) return; ov.cx = 0.5; ov.cy = 0.5; ovTouched(); });
  $('ov-undo').addEventListener('click', function () { editCopy(); note('ov-msg', ''); renderOverlay(); });
  (function () {
    var cv = $('ov-canvas'), last = null;
    function face() { return cv.getBoundingClientRect().width; }   /* the preview is the front of the magnet */
    function nudge(dx, dy) { ov.cx = C.clamp(ov.cx + dx, -0.5, 1.5); ov.cy = C.clamp(ov.cy + dy, -0.5, 1.5); ovTouched(); }
    cv.addEventListener('pointerdown', function (e) { try { cv.setPointerCapture(e.pointerId); } catch (err) {} last = { id: e.pointerId, x: e.clientX, y: e.clientY, rx: ov ? ov.cx : 0.5, ry: ov ? ov.cy : 0.5 }; });
    cv.addEventListener('pointermove', function (e) {
      if (!last || last.id !== e.pointerId || !ov) return;
      var F = face(); if (!F) return;
      /* follow the finger, snapping to the centre lines when close */
      last.rx = C.clamp(last.rx + (e.clientX - last.x) / F, -0.5, 1.5);
      last.ry = C.clamp(last.ry + (e.clientY - last.y) / F, -0.5, 1.5);
      ov.cx = C.snapCentre(last.rx); ov.cy = C.snapCentre(last.ry); ovTouched();
      last.x = e.clientX; last.y = e.clientY;
    });
    function end(e) { if (last && last.id === e.pointerId) last = null; }
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    cv.addEventListener('keydown', function (e) {
      var d = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[e.key];
      if (!d || !ov) return;
      e.preventDefault(); nudge(d[0], d[1]);
    });
  })();
  $('ov-save').addEventListener('click', async function () {
    var ev = state.event; if (!ev || !ov || state.busy) return;
    var btn = this, old = ev.overlay_path, path = old;
    state.busy = true; btn.disabled = true; note('ov-msg', 'Saving the overlay.');
    try {
      if (ov.blob) {
        path = ev.id + '/' + Date.now() + '.png';
        var up = await sb.storage.from('overlays').upload(path, ov.blob, { contentType: 'image/png', cacheControl: '3600', upsert: false });
        if (up.error) throw up.error;
      }
      var res = await sb.from('events').update({ overlay_path: path, overlay_scale: Math.round(ov.scale * 1000) / 1000, overlay_x: Math.round(ov.cx * 10000) / 10000, overlay_y: Math.round(ov.cy * 10000) / 10000 }).eq('id', ev.id).select().single();
      if (res.error) throw res.error;
      if (old && old !== path) await sb.storage.from('overlays').remove([old]);
      state.event = res.data;
      state.overlay = { img: ov.img, iw: ov.iw, ih: ov.ih, scale: ov.scale, cx: ov.cx, cy: ov.cy };
      editCopy(); renderOverlay(); overlayChanged();
      note('ov-msg', 'Saved. Every magnet for this event now has this overlay, for guests and on the print sheets.', 'good');
    } catch (err) {
      if (!lostSession(err)) note('ov-msg', 'The overlay did not save. Check the connection and try again.', 'bad');
    }
    state.busy = false; btn.disabled = false;
  });
  $('ov-remove').addEventListener('click', async function () {
    var ev = state.event; if (!ev || !ev.overlay_path || state.busy) return;
    var btn = this, old = ev.overlay_path;
    state.busy = true; btn.disabled = true;
    var res = await sb.from('events').update({ overlay_path: null, overlay_scale: 1, overlay_x: 0.5, overlay_y: 0.5 }).eq('id', ev.id).select().single();
    state.busy = false; btn.disabled = false;
    if (lostSession(res.error)) return;
    if (res.error) { note('ov-msg', 'The overlay was not removed. Try again.', 'bad'); return; }
    await sb.storage.from('overlays').remove([old]);
    state.event = res.data; state.overlay = null; ov = null;
    renderOverlay(); overlayChanged();
    note('ov-msg', 'Overlay removed. Magnets for this event print as plain photos.', 'good');
  });

  /* ---------- after the event ---------- */
  var purgeMode = 'purge';
  function purgeReset() { $('purge-confirm').hidden = true; $('purge-open').hidden = false; $('remove-open').hidden = false; }
  function purgeAsk(mode) {
    purgeMode = mode;
    var n = state.orders.length;
    $('purge-text').textContent = mode === 'remove'
      ? 'This removes the event from your list and permanently deletes ' + plural(n, 'order') + ' and every uploaded photo. The QR code for it stops working. It cannot be undone.'
      : 'This closes the event and permanently deletes ' + plural(n, 'order') + ' and every uploaded photo. It cannot be undone.';
    $('purge-confirm').hidden = false; $('purge-open').hidden = true; $('remove-open').hidden = true; note('purge-msg', '');
  }
  $('purge-open').addEventListener('click', function () { purgeAsk('purge'); });
  $('remove-open').addEventListener('click', function () { purgeAsk('remove'); });
  $('purge-no').addEventListener('click', purgeReset);
  $('purge-yes').addEventListener('click', async function () {
    var ev = state.event, btn = this; if (!ev || state.busy) return;
    state.busy = true; btn.disabled = true; discardPending();
    var say = function (t) { note('purge-msg', t); };
    try {
      if (purgeMode === 'remove') {
        stopPolling();
        await removeEvent(ev, say);
        state.busy = false; btn.disabled = false; purgeReset();
        state.event = null;
        await loadEvents(); show('view-events');
        note('events-msg', '"' + ev.name + '" was removed.', 'good');
        return;
      }
      var out = await purgeEvent(ev, say);
      state.event = out.event; renderStatus();
      state.blobs = new Map(); state.pics = new Map(); state.thumbs = new Map(); state.sheetsRung = 0; state.sig = ''; state.known = null; clearNew();
      await loadOrders();
      note('purge-msg', 'Done. ' + (out.removed === 1 ? '1 photo was' : out.removed + ' photos were') + ' deleted along with the orders.', 'good');
    } catch (err) {
      if (!lostSession(err)) note('purge-msg', STOPPED, 'bad');
      if (purgeMode === 'remove' && state.event) startPolling();
    }
    state.busy = false; btn.disabled = false; purgeReset();
  });

  /* ---------- print sheets ---------- */
  async function buildPdf(rows) {
    /* Never print an overlay event without its overlay. */
    if (state.event.overlay_path && !state.overlay) {
      await loadOverlay(state.event);
      if (!state.overlay) throw new Error('OVERLAY');
    }
    var lift = state.lift = await C.loadLift(sb); renderLift();
    var slots = [], images = {};
    rows.forEach(function (r) { for (var i = 0; i < r.photo.qty; i++) slots.push(r); });
    for (var k = 0; k < rows.length; k++) {
      var pic = await photoPic(rows[k].photo.path), c = document.createElement('canvas');
      c.width = c.height = Math.round(T.photo * (window.SONA.printPpi || 360));
      drawFramed(c, pic, framing(rows[k].photo), false, rowOverlay(rows[k]), lift);
      images[rows[k].photo.id] = c.toDataURL('image/jpeg', 0.95);
      c.width = c.height = 0;
    }
    var stamp = new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    var other = state.partner && rows.some(function (r) { return r.ev && r.ev.id === state.partner.event.id; }) ? state.partner.event : null;
    return Sheet.buildPdf(T, slots, {
      image: function (r) { return images[r.photo.id]; },
      key: function (r) { return r.photo.id; },
      label: function (r) { return (other && r.ev && r.ev.id === other.id ? shortName(other) + ' ' : '') + '#' + r.order.order_no + ' ' + r.order.guest_name; }
    }, state.event.name + (other ? ' + ' + other.name : '') + '  |  ' + stamp + '  |  ' + DEVICE_KIND + ' ' + DEVICE.slice(4, 8) + (lift ? '  |  Brighten ' + lift : ''));
  }
  var HINT_BEFORE = 'Opening or printing the PDF marks these magnets as printed, so they will not print twice.';
  var HINT_AFTER = 'Marked as printed. In the PDF tab tap Share, then Print. Paper size US Letter (not borderless), 100%. The 2 inch line on the sheet must measure 2 inches. If the print fails, open the PDF again here, or use the buttons on the order.';
  function release(ids) {
    if (!ids || !ids.length) return Promise.resolve();
    return sb.rpc('release_photos', { p_ids: ids, p_device: DEVICE }).then(function () {}, function () {});
  }
  function discardPending(quiet) {
    var pend = state.pending;
    if (pend) {
      URL.revokeObjectURL(pend.url); state.pending = null;
      if (!pend.marked && !quiet) release(pend.claimed).then(function () { if (state.event) loadOrders(); });
    }
    $('ready').hidden = true;
  }
  async function makeSheets(mode, order, photo) {
    if (state.busy) return;
    if (state.drawStale) { $('stale-bar').hidden = false; note('print-msg', 'Update the page first (the red box above): it prints magnets differently from the other devices.', 'bad'); return; }
    if (!window.jspdf) { note('print-msg', 'The PDF tool did not load. Reload the page.', 'bad'); return; }
    var rows;
    if (mode === 'order') rows = order.order_photos.map(function (p) { return { order: order, photo: p }; });
    else if (mode === 'rest') { rows = order.order_photos.filter(function (p) { return !p.printed_at; }).map(function (p) { return { order: order, photo: p }; }); mode = 'order'; }
    /* one photo out of an order: a single replacement copy if it was printed before, else all its copies */
    else if (mode === 'photo') { rows = [{ order: order, photo: photo.printed_at ? Object.assign({}, photo, { qty: 1 }) : photo }]; mode = 'order'; }
    else { rows = waitingRows(); if (mode === 'full') rows = fullSheetRows(rows, layout().per); }
    if (!rows.length) return;
    state.busy = true;
    /* Open the new tab now, while the tap still counts, and load the sheet into it once it is built. */
    var tab = openTab();
    /* let go of an unopened sheet before reserving again, in that order */
    var before = state.pending && !state.pending.marked ? state.pending.claimed : [];
    discardPending(true);
    note('print-msg', 'Building the PDF.');
    var claimed = [], shared = false;
    try {
      await release(before);
      /* reserve the magnets first, so another device cannot put them on its own sheet */
      var need = rows.filter(function (r) { return !r.photo.printed_at; }).map(function (r) { return r.photo.id; });
      if (need.length) {
        var got = await sb.rpc('claim_photos', { p_ids: need, p_device: DEVICE });
        if (got.error) throw got.error;
        claimed = (got.data || []).map(function (x) { return typeof x === 'string' ? x : (x && (x.id || x.claim_photos)); });
        if (claimed.length < need.length) {
          if (mode === 'order') {
            release(claimed); state.busy = false; closeTab(tab);
            note('print-msg', 'Another device is printing order #' + order.order_no + ' right now, so it was not printed again here.', 'bad');
            loadOrders(); return;
          }
          rows = rows.filter(function (r) { return r.photo.printed_at || claimed.indexOf(r.photo.id) >= 0; });
          shared = true;
          if (!rows.length) {
            state.busy = false; closeTab(tab);
            note('print-msg', 'Another device just took those magnets for its own sheet. Nothing was left to print here.', 'bad');
            loadOrders(); return;
          }
        }
      }
      var out = await buildPdf(rows), url = URL.createObjectURL(out.blob);
      /* a normal web address opens in a new tab on every phone; the copy held in this page is the fallback */
      var link = await saveSheet(out.blob), href = link || url, opened = false;
      if (tab && !tab.closed) { try { tab.location.replace(href); opened = true; } catch (err) { opened = false; } }
      state.pending = { rows: rows, url: url, marked: false, claimed: claimed, claimedAt: Date.now(), file: pdfFile(out.blob), sheets: out.sheets, magnets: out.magnets };
      /* From the home screen app the phone's own share sheet is the dependable way to reach Print. */
      var shareable = canSharePdf(state.pending.file);
      $('ready-share').hidden = !shareable;
      $('ready-open').className = 'btn' + (shareable && asApp() ? ' small' : ' primary');
      $('ready-share').className = 'btn' + (asApp() ? ' primary' : ' small');
      $('ready-text').textContent = (opened ? 'Opened in a new tab: ' : 'Ready: ') + (mode === 'order' ? 'order #' + order.order_no + ' for ' + order.guest_name + ', ' : '') +
        plural(out.magnets, 'magnet') + ' on ' + plural(out.sheets, 'sheet') + '.' + (shared ? ' Another device took the rest for its own sheet.' : '');
      $('ready-open').href = href; $('ready-open').textContent = 'Open PDF to print';
      $('ready-save').href = url; $('ready-save').download = 'sona-sheets-' + Date.now() + '.pdf';
      $('ready-hint').textContent = HINT_BEFORE;
      $('ready-discard').hidden = false; $('ready-mark').hidden = true; $('ready-done').hidden = true;
      $('ready').hidden = false; $('last-sheet').hidden = true;
      note('print-msg', '');
      if (opened) markPending(); else { renderOrders(); loadOrders(); }
    } catch (err) {
      closeTab(tab);
      release(claimed);
      if (!lostSession(err)) note('print-msg', String(err && err.message) === 'OVERLAY' ? 'The overlay for this event could not load, so no sheet was made. Check the connection and try again.' : 'The PDF could not be built. Check the connection and try again.', 'bad');
    }
    state.busy = false;
  }
  function openTab(what) {
    if (asApp()) return null;   /* the home screen app has no tabs: it shows the Open and Print buttons instead */
    what = what || 'sheet';
    try {
      var w = window.open('', '_blank');
      if (!w) return null;
      w.document.write('<!DOCTYPE html><title>Sona Magnets ' + what + '</title><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<body style="margin:0;padding:32px;font:600 20px system-ui,sans-serif;color:#1B1F3B;background:#FDF8EE">Building your ' + what + '. One moment.' +
        '<p id="slow" hidden style="font-weight:400">Taking a while? Close this tab, go back to the Sona Magnets tab and press Open PDF to print.</p>' +
        '<script>setTimeout(function () { document.getElementById("slow").hidden = false; }, 12000);<\/script></body>');
      w.document.close();
      return w;
    } catch (err) { return null; }
  }
  function closeTab(w) { try { if (w && !w.closed) w.close(); } catch (err) {} }
  /* Saves the sheet where only staff can reach it and returns a link that works for 12 hours. */
  var savedPaths = {};   /* signed link -> file path, so Print history can find the file again */
  function saveSheet(blob, folder) {
    var ev = state.event;
    folder = folder || (ev && ev.id) || 'signs';
    var work = (async function () {
      var path = folder + '/' + Date.now() + '-d' + DRAW + '-' + Math.random().toString(36).slice(2, 8) + '.pdf';
      var up = await sb.storage.from('sheets').upload(path, blob, { contentType: 'application/pdf', upsert: false });
      if (up.error) return null;
      var signed = await sb.storage.from('sheets').createSignedUrl(path, 12 * 3600);
      if (signed.error || !signed.data) return null;
      savedPaths[signed.data.signedUrl] = path;
      return signed.data.signedUrl;
    })().catch(function () { return null; });
    return Promise.race([work, new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 25000); })]);
  }
  async function markPending() {
    var pend = state.pending; if (!pend || pend.marked) return;
    pend.marked = true;
    $('ready-discard').hidden = true; $('ready-done').hidden = false;
    $('ready-open').textContent = 'Open PDF again';
    $('ready-hint').textContent = HINT_AFTER;
    var ids = pend.rows.map(function (r) { return r.photo.id; });
    var r1 = await sb.from('order_photos').update({ printed_at: new Date().toISOString(), claimed_at: null, claimed_by: null }).in('id', ids);
    if (r1.error) {
      pend.marked = false;
      if (lostSession(r1.error)) return;
      $('ready-mark').hidden = false;
      $('ready-hint').textContent = 'The PDF opened, but these could not be marked as printed. Press Mark these as printed once the connection is back.';
      return;
    }
    $('ready-mark').hidden = true;
    keepLast(pend);
    /* count the paper for the end-of-night summary */
    var otherId = state.partner ? state.partner.event.id : null, theirs = 0;
    pend.rows.forEach(function (r) { if (otherId && r.ev && r.ev.id === otherId) theirs += r.photo.qty; });
    var seenOrder = {}, names = [];
    pend.rows.forEach(function (r) { if (!seenOrder[r.order.id]) { seenOrder[r.order.id] = 1; names.push('#' + r.order.order_no + ' ' + r.order.guest_name); } });
    var logs = [{ event_id: state.event.id, sheets: pend.sheets || 0, magnets: (pend.magnets || 0) - theirs, device: DEVICE,
      device_label: DEVICE_KIND + ' ' + DEVICE.slice(4, 8),
      path: savedPaths[$('ready-open').href] || null, names: names.join(', ').slice(0, 900) }];
    if (theirs) logs.push({ event_id: otherId, sheets: 0, magnets: theirs, device: DEVICE });
    sb.from('print_log').insert(logs).then(function () { loadPrintLog(); renderLast(); if ($('history').open) loadHistory(); }, function () {});
    var finished = [];
    pend.rows.forEach(function (r) {
      var o = r.order;
      if (o.status === 'new' && finished.indexOf(o.id) < 0 && o.order_photos.every(function (p) { return p.printed_at || ids.indexOf(p.id) >= 0; })) finished.push(o.id);
    });
    if (finished.length) await sb.from('orders').update({ status: 'printed' }).in('id', finished).eq('status', 'new');
    await loadOrders();
  }
  $('print-one').addEventListener('click', function () { makeSheets('full'); });
  $('print-all').addEventListener('click', function () {
    /* photo booth: full sheets save the most paper, so a part sheet is a choice, not a slip of the finger */
    if (isBooth() && !simpleOn()) {
      var per = layout().per, n = tally(waitingRows()), short = (per - n % per) % per;
      if (short && !window.confirm('This prints a sheet with ' + short + ' empty ' + (short === 1 ? 'space' : 'spaces') + '. Print it anyway? (Good for the last guests of the event.)')) return;
    }
    makeSheets('all');
  });
  /* The links open or save the PDF by themselves; marking happens alongside. */
  function pdfFile(blob, name) {
    try { return new File([blob], name || 'sona-magnets-sheets.pdf', { type: 'application/pdf' }); } catch (err) { return null; }
  }
  function canSharePdf(file) {
    try { return !!(file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })); } catch (err) { return false; }
  }
  function asApp() {
    try { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch (err) { return false; }
  }
  $('ready-share').addEventListener('click', function () {
    var pend = state.pending; if (!pend || !pend.file) return;
    navigator.share({ files: [pend.file], title: 'Sona Magnets sheets' }).then(function () { markPending(); }, function () {});
  });
  $('ready-open').addEventListener('click', function () { markPending(); });
  $('ready-save').addEventListener('click', function () { markPending(); });
  $('ready-mark').addEventListener('click', function () { markPending(); });
  $('ready-discard').addEventListener('click', function () { discardPending(); renderOrders(); renderLast(); });
  $('ready-done').addEventListener('click', function () { $('ready').hidden = true; renderOrders(); renderLast(); });
  /* Reprint last sheet: the same PDF again, exactly as printed. Nothing in the orders changes.
     Kept on this device: the file itself until the page reloads, and its link (good for 12 hours) after that. */
  /* ---------- Print history: every sheet printed at this event, newest first, to open and print again ---------- */
  async function loadHistory() {
    var ev = state.event, list = $('history-list'); if (!ev) return;
    note('history-msg', 'Loading.');
    try {
      var files = await sb.storage.from('sheets').list(ev.id, { limit: 200, sortBy: { column: 'created_at', order: 'desc' } });
      if (files.error) throw files.error;
      var logs = await sb.from('print_log').select('path, sheets, magnets, names, created_at').eq('event_id', ev.id).not('path', 'is', null);
      var byPath = {}; (logs.data || []).forEach(function (l) { byPath[l.path] = l; });
      var pdfs = (files.data || []).filter(function (f) { return f.id && /\.pdf$/i.test(f.name); }).map(function (f) { return ev.id + '/' + f.name; });
      if (!state.event || state.event.id !== ev.id) return;
      list.replaceChildren();
      if (!pdfs.length) { note('history-msg', 'Nothing printed yet. Every sheet you print shows up here.'); return; }
      var signed = await sb.storage.from('sheets').createSignedUrls(pdfs, 12 * 3600);
      var urls = {}; ((signed && signed.data) || []).forEach(function (x) { if (x.signedUrl) urls[x.path] = x.signedUrl; });
      var meta = {}; (files.data || []).forEach(function (f) { meta[ev.id + '/' + f.name] = f; });
      pdfs.forEach(function (path) {
        var l = byPath[path], f = meta[path], at = new Date(when((l && l.created_at) || f.created_at));
        var li = el('li', 'histrow');
        var txt = el('div', 'histtext');
        txt.appendChild(el('strong', null, at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + (at.toDateString() === new Date().toDateString() ? '' : ', ' + at.toLocaleDateString([], { month: 'short', day: 'numeric' }))));
        txt.appendChild(el('span', 'note', l ? plural(l.magnets || 0, 'magnet') + ' on ' + plural(l.sheets || 1, 'sheet') + (l.names ? ': ' + l.names : '') : 'Sheet made before history was kept (or one that was cancelled).'));
        li.appendChild(txt);
        var current = drawnNow(path);
        if (!current) {
          li.classList.add('old');
          txt.appendChild(el('span', 'note bad', 'Made by an older version of the app, so the magnets may not match what guests saw. To print these again, use Reprint now on each order.'));
        }
        var a = el('a', 'btn small', current ? 'Open to reprint' : 'View only'); a.target = '_blank'; a.rel = 'noopener';
        if (!current) a.addEventListener('click', function (e) {
          if (!window.confirm('This sheet was made by an older version of the app and may print differently from what guests saw. Open it anyway, just to look?')) e.preventDefault();
        });
        if (urls[path]) a.href = urls[path]; else { a.removeAttribute('href'); a.textContent = 'Could not load'; }
        li.appendChild(a);
        list.appendChild(li);
      });
      note('history-msg', 'Opening one prints the same PDF again. The orders stay as they are. Kept for two weeks.');
    } catch (err) {
      if (!lostSession(err)) note('history-msg', 'The history could not load. Check the connection and open it again.', 'bad');
    }
  }
  /* ---------- Brighten for print: one number for every device, and a test sheet to find it ---------- */
  var liftShown = 12, liftBusy = false, liftSaving = null;
  function liftName(n) { return n ? String(n) : 'Off'; }
  function renderLift() {
    var n = state.lift || 0;
    $('lift-now').textContent = n ? n + ' of ' + C.LIFT_MAX : 'off';
    $('lift-n').textContent = liftName(n);
    /* until the shared number has loaded, there is nothing to count from */
    $('lift-less').disabled = state.lift == null || n <= 0; $('lift-more').disabled = state.lift == null || n >= C.LIFT_MAX;
  }
  function resetLift() {
    liftShown = 12; $('lift').open = false; $('lift-done').hidden = true; note('lift-msg', ''); note('lift-test-msg', '');
    renderLift();
    C.loadLift(sb).then(function (n) { if (!liftSaving) { state.lift = n; renderLift(); } });
  }
  /* quick taps are saved once, when the tapping stops */
  function setLift(by) {
    state.lift = Math.max(0, Math.min(C.LIFT_MAX, (state.lift || 0) + by)); renderLift();
    note('lift-msg', 'Saving.');
    clearTimeout(liftSaving); liftSaving = setTimeout(saveLift, 500);
  }
  async function saveLift() {
    var n = state.lift, r = await sb.from('print_settings').update({ lift: n, updated_at: new Date().toISOString() }).eq('id', 1).select('lift');
    if (state.lift !== n) return;   /* tapped again meanwhile: that save is on its way */
    liftSaving = null;
    if (lostSession(r.error)) return;
    if (r.error || !r.data || !r.data.length) {
      state.lift = await C.loadLift(sb); renderLift();
      note('lift-msg', 'That did not save, so it is back to ' + liftName(state.lift).toLowerCase() + '. Check the connection and try again.', 'bad'); return;
    }
    C.keepLift(n);
    note('lift-msg', n ? 'Saved for every phone and iPad. New sheets print dark photos brighter.' : 'Off. Photos print just as they were sent.', 'good');
  }
  function renderLiftPhotos() {
    var box = $('lift-photos'), all = [];
    state.orders.slice().sort(function (a, b) { return b.order_no - a.order_no; }).forEach(function (o) { o.order_photos.forEach(function (p) { all.push({ o: o, p: p }); }); });
    box.replaceChildren();
    all.slice(0, liftShown).forEach(function (x) {
      var b = button('thumb', null, 'Make a test sheet of this photo', function () { liftTest(x.o, x.p); });
      b.setAttribute('aria-label', 'Test sheet of a photo from the order for ' + x.o.guest_name);
      var cv = document.createElement('canvas'); cv.width = cv.height = 168; b.appendChild(cv);
      photoThumb(x.p.path).then(function (pic) { drawFramed(cv, pic, framing(x.p), true); }).catch(function () { b.title = 'Photo could not load'; });
      box.appendChild(b);
    });
    $('lift-older').hidden = all.length <= liftShown;
    if (!all.length) note('lift-test-msg', 'This event has no photos yet.');
  }
  /* One sheet, the same photo nine times: off, then 1 to 8. The number is printed on the edge that folds behind,
     so it can still be read on the back of the finished magnet. Nothing is marked as printed. */
  async function liftTest(o, p) {
    if (liftBusy) return;
    if (state.drawStale) { $('stale-bar').hidden = false; note('lift-test-msg', 'Update the page first (the red box above).', 'bad'); return; }
    if (!window.jspdf) { note('lift-test-msg', 'The PDF tool did not load. Reload the page.', 'bad'); return; }
    liftBusy = true; $('lift-done').hidden = true;
    var tab = openTab('test sheet');
    note('lift-test-msg', 'Building the test sheet.');
    try {
      if (state.event.overlay_path && !state.overlay) { await loadOverlay(state.event); if (!state.overlay) throw new Error('OVERLAY'); }
      var pic = await photoPic(p.path), px = Math.round(T.photo * (window.SONA.printPpi || 360)), images = [], c = document.createElement('canvas');
      c.width = c.height = px;
      drawFramed(c, pic, framing(p), false, null);
      var dark = C.brighten(c.getContext('2d'), px, 0);
      if (dark < 0.2) {
        closeTab(tab); liftBusy = false;
        note('lift-test-msg', 'That photo is already bright, so all nine would look the same. Tap one that printed too dark.', 'bad'); return;
      }
      for (var n = 0; n <= C.LIFT_MAX; n++) { drawFramed(c, pic, framing(p), false, undefined, n); images.push(c.toDataURL('image/jpeg', 0.95)); }
      c.width = c.height = 0;
      var name = function (i) { return i ? 'Brighten ' + i : 'Off'; };
      var out = Sheet.buildPdf(T, images.map(function (x, i) { return i; }), { image: function (i) { return images[i]; }, key: function (i) { return 'lift' + i; }, label: name, bottom: name },
        'Brighten test  |  #' + o.order_no + ' ' + o.guest_name + '  |  ' + DEVICE_KIND + ' ' + DEVICE.slice(4, 8));
      var url = URL.createObjectURL(out.blob), href = (await saveSheet(out.blob, 'signs')) || url, opened = false;
      if (tab && !tab.closed) { try { tab.location.replace(href); opened = true; } catch (err) { opened = false; } }
      var file = pdfFile(out.blob), share = canSharePdf(file);
      $('lift-open').href = href;
      $('lift-share').hidden = !share; $('lift-share').onclick = function () { navigator.share({ files: [file] }).catch(function () {}); };
      $('lift-done').hidden = false;
      note('lift-test-msg', (opened ? 'Opened in a new tab.' : 'Ready.') + ' Print it on your usual paper, press the ones you like, then set that number above.', 'good');
    } catch (err) {
      closeTab(tab);
      if (!lostSession(err)) note('lift-test-msg', String(err && err.message) === 'OVERLAY' ? 'The overlay could not load, so no sheet was made. Try again.' : 'The test sheet could not be made. Check the connection and try again.', 'bad');
    }
    liftBusy = false;
  }
  $('lift-less').addEventListener('click', function () { setLift(-1); });
  $('lift-more').addEventListener('click', function () { setLift(1); });
  $('lift-older').addEventListener('click', function () { liftShown += 12; renderLiftPhotos(); });
  $('lift').addEventListener('toggle', function () { if ($('lift').open) { renderLiftPhotos(); if (!liftSaving) C.loadLift(sb).then(function (n) { if (!liftSaving) { state.lift = n; renderLift(); } }); } });
  $('history').addEventListener('toggle', function () { if ($('history').open) loadHistory(); });
  /* ---------- is this page the newest version? Checked every minute and whenever the page comes back into view ---------- */
  async function checkBuild() {
    try {
      var res = await fetch('/config.js?ts=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      var text = await res.text(), m = /build:\s*'([^']+)'/.exec(text), d = /draw:\s*(\d+)/.exec(text);
      var newer = !!(m && window.SONA.build && m[1] !== window.SONA.build);
      /* the way magnets are drawn has changed since this page loaded: printing waits until it is updated,
         so no device can print sheets that differ from the others */
      state.drawStale = !!(d && Number(d[1]) > DRAW);
      $('stale-bar').hidden = !(newer || state.drawStale);
      $('stale-bar').classList.toggle('blocking', state.drawStale);
      $('stale-text').textContent = state.drawStale ? 'This page is out of date and prints magnets differently from the other devices. Update to print.'
        : 'This page is out of date. Update before you print, so every device prints the same.';
    } catch (err) {}
  }
  $('stale-go').addEventListener('click', function () { location.reload(); });
  setInterval(checkBuild, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) checkBuild(); });
  checkBuild();
  function lastKey() { return 'sona-last-sheet-' + (state.event ? state.event.id : ''); }
  function keepLast(pend) {
    var href = $('ready-open').href;
    /* no saved link (offline): a copy of the file of its own, so clearing this print's copy does not break it */
    if (!href || href.indexOf('blob:') === 0) href = pend.file ? URL.createObjectURL(pend.file) : href;
    var seen = {}, nm = [];
    pend.rows.forEach(function (r) { if (!seen[r.order.id]) { seen[r.order.id] = 1; nm.push('#' + r.order.order_no + ' ' + r.order.guest_name); } });
    state.lastSheet = { eventId: state.event && state.event.id, href: href, file: pend.file, magnets: pend.magnets, sheets: pend.sheets, names: nm.join(', ').slice(0, 300), at: Date.now() };
    try { if (href && href.indexOf('blob:') !== 0) localStorage.setItem(lastKey(), JSON.stringify({ href: href, magnets: pend.magnets, sheets: pend.sheets, at: state.lastSheet.at, draw: DRAW })); } catch (err) {}
    renderLast();
  }
  /* Reprint last sheet = the newest sheet printed at this event on ANY staff device, checked again at the moment
     it is tapped. (It used to remember only this device's last print, so after another device printed, it
     brought back an older sheet.) It says when, on which device and whose orders are on it. */
  async function latestSheet() {
    var ev = state.event; if (!ev) return null;
    var best = null;
    try {
      var r = await sb.from('print_log').select('path, sheets, magnets, names, device_label, created_at').eq('event_id', ev.id)
        .not('path', 'is', null).order('created_at', { ascending: false }).limit(1);
      var row = r && !r.error && r.data && r.data[0];
      if (row) best = { path: row.path, magnets: row.magnets, sheets: row.sheets, names: row.names, who: row.device_label, at: when(row.created_at) };
    } catch (err) {}
    /* this device's own last print, if newer (say the log has not saved yet, or the connection dropped) */
    var mine = state.lastSheet && state.lastSheet.eventId === ev.id ? state.lastSheet : null;
    if (mine && (!best || mine.at > best.at + 5000)) best = { href: mine.href, file: mine.file, magnets: mine.magnets, sheets: mine.sheets, names: mine.names, who: DEVICE_KIND + ' ' + DEVICE.slice(4, 8) + ' (this one)', at: mine.at };
    if (best && best.path && !drawnNow(best.path)) best.old = true;
    return best;
  }
  function lastLine(last) {
    var t = new Date(last.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return 'Last sheet: ' + t + (last.who ? ' on ' + last.who : '') + ', ' + plural(last.magnets || 0, 'magnet') +
      ((last.sheets || 1) > 1 ? ' on ' + plural(last.sheets, 'sheet') : '') + (last.names ? ': ' + last.names : '') + '.';
  }
  var lastSeq = 0;
  async function renderLast() {
    var ev = state.event; if (!ev) { $('last-sheet').hidden = true; return; }
    var seq = ++lastSeq, last = await latestSheet();
    if (seq !== lastSeq || !state.event || state.event.id !== ev.id) return;
    state.shownLast = last;
    $('last-sheet').hidden = !last || !$('ready').hidden;
    if (!last) return;
    $('last-share').hidden = true; $('last-open').hidden = false;
    $('last-open').removeAttribute('href');
    $('last-text').textContent = last.old ? lastLine(last) + ' It was made by an older version of the app, so reprint those orders from Printed instead.'
      : lastLine(last) + ' Prints the same PDF again; the orders stay as they are.' + ((last.sheets || 1) > 1 ? ' Only need one page? Pick it in the print screen.' : '');
    $('last-open').hidden = !!last.old;
  }
  $('last-open').addEventListener('click', async function (e) {
    e.preventDefault();
    var shown = state.shownLast;
    /* open the tab now (a tap is needed for that), then point it at the newest sheet */
    var tab = null; try { tab = window.open('', '_blank'); } catch (err) {}
    var last = await latestSheet();
    if (!last || last.old) { if (tab) tab.close(); renderLast(); return; }
    if (shown && last.at !== shown.at) {
      /* another device printed since this was shown: say so, rather than print something unexpected */
      if (tab) tab.close();
      state.shownLast = last; renderLast();
      window.alert('A newer sheet was printed since this was shown: ' + lastLine(last) + ' Tap Reprint last sheet again to print it.');
      return;
    }
    var url = last.href;
    if (last.path) { var sg = await sb.storage.from('sheets').createSignedUrl(last.path, 3600); url = sg && sg.data ? sg.data.signedUrl : null; }
    if (!url) { if (tab) tab.close(); note('print-msg', 'That sheet could not be opened. Check the connection and try again.', 'bad'); return; }
    if (tab && !tab.closed) tab.location.replace(url); else location.assign(url);
  });
  $('last-share').addEventListener('click', function () {
    var last = state.lastSheet; if (!last || !last.file) return;
    navigator.share({ files: [last.file], title: 'Sona Magnets sheet' }).catch(function () {});
  });

  /* ---------- table signs: one tap makes the sign a PDF and opens it in a new tab ---------- */
  var signState = { busy: false, file: null, url: null };
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a.signpdf') : null;
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var href = a.getAttribute('href');
    if (!href) return;
    e.preventDefault();
    openSign(href, a.id === 'sign-qr' ? 'QR sign' : /prices/.test(href) ? 'price sign' : '"How it works" sign');
  });
  function signPanel(text, hint) {
    $('sign-text').textContent = text; $('sign-hint').textContent = hint || '';
    $('sign-ready').hidden = false;
  }
  async function openSign(href, label) {
    if (signState.busy) return;
    signState.busy = true;
    var tab = openTab('sign');
    if (signState.url) { try { URL.revokeObjectURL(signState.url); } catch (err) {} }
    signState.file = null; signState.url = null;
    $('sign-share').hidden = true; $('sign-open').hidden = true; $('sign-save').hidden = true;
    signPanel('Making the ' + label + ' PDF. One moment.');
    try {
      var buf = await C.signPdf(href);
      var blob = new Blob([buf], { type: 'application/pdf' }), url = URL.createObjectURL(blob);
      var inEvent = !$('view-event').hidden && state.event;
      var link = await saveSheet(blob, inEvent ? state.event.id + '/signs' : 'signs'), go = link || url, opened = false;
      if (!inEvent) tidySigns();
      if (tab && !tab.closed) { try { tab.location.replace(go); opened = true; } catch (err) { opened = false; } }
      signState.url = url; signState.file = pdfFile(blob, 'sona-magnets-' + label.replace(/[^a-z]+/gi, '-').toLowerCase().replace(/^-|-$/g, '') + '.pdf');
      var shareable = canSharePdf(signState.file);
      $('sign-share').hidden = !shareable;
      $('sign-share').className = 'btn' + (asApp() ? ' primary' : ' small');
      $('sign-open').hidden = false; $('sign-open').href = go;
      $('sign-open').className = 'btn' + (shareable && asApp() ? ' small' : ' primary');
      $('sign-open').textContent = opened ? 'Open PDF again' : 'Open PDF to print';
      $('sign-save').hidden = false; $('sign-save').href = url; $('sign-save').download = signState.file ? signState.file.name : 'sona-magnets-sign.pdf';
      signPanel(opened ? 'The ' + label + ' opened as a PDF in a new tab.' : 'The ' + label + ' PDF is ready.',
        'Print it at 100% (Actual size) on Letter paper. On an iPhone: open the PDF, tap Share, then Print.');
    } catch (err) {
      closeTab(tab);
      $('sign-open').hidden = false; $('sign-open').href = href; $('sign-open').className = 'btn small'; $('sign-open').textContent = 'Open the sign page instead';
      signPanel('The ' + label + ' PDF could not be made. Check the connection and try again.');
    }
    signState.busy = false;
  }
  /* Signs made outside an event are kept two days, long enough to print, then cleared. */
  function tidySigns() {
    sb.storage.from('sheets').list('signs', { limit: 200 }).then(function (r) {
      var old = (r.data || []).filter(function (f) { var t = when(f.created_at); return t > 0 && Date.now() - t > 2 * 86400000; })
        .map(function (f) { return 'signs/' + f.name; });
      if (old.length) return sb.storage.from('sheets').remove(old);
    }).catch(function () {});
  }
  $('sign-share').addEventListener('click', function () {
    if (!signState.file) return;
    navigator.share({ files: [signState.file], title: 'Sona Magnets sign' }).catch(function () {});
  });
  $('sign-close').addEventListener('click', function () { $('sign-ready').hidden = true; });

  /* ---------- start ---------- */
  if (!window.supabase) { show('view-login'); note('login-msg', 'The page did not finish loading. Check the connection and reload.', 'bad'); return; }
  sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    global: { fetch: staffFetch }
  });
  sb.auth.onAuthStateChange(function (event) { if (event === 'SIGNED_OUT' && $('view-login').hidden) signedOut('You were signed out. Please sign in again.'); });
  sb.auth.getSession().then(function (r) { route(r.data.session); }).catch(function () { show('view-login'); });
})();
