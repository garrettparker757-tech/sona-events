/* Shared helpers: photo cropping and the drag / pinch / zoom editor. */
(function () {
  'use strict';
  var clamp = function (v, lo, hi) { return Math.min(hi, Math.max(lo, v)); };

  function cropRect(it) {
    var s = Math.min(it.iw, it.ih) / it.zoom;
    var cx = clamp(it.cx * it.iw, s / 2, it.iw - s / 2);
    var cy = clamp(it.cy * it.ih, s / 2, it.ih - s / 2);
    return { sx: cx - s / 2, sy: cy - s / 2, s: s };
  }
  function normalize(it) {
    var r = cropRect(it);
    it.cx = (r.sx + r.s / 2) / it.iw;
    it.cy = (r.sy + r.s / 2) / it.ih;
  }
  /* A photo either fills the square (cropped) or, with fit on, sits whole on the front of the magnet
     with white filling the rest. FIT_SHARE is how much of the front its longer side covers:
     1 runs edge to edge across the front, a smaller number leaves a white edge all round. */
  var FIT_SHARE = 1;
  /* A fitted photo can be zoomed in a little (it.fz): the white bars shrink and the long ends run past
     the edge of the front. At fitMax the shorter side reaches the edge and the bars are gone.
     it.fx / it.fy say which point of the photo sits at the centre of the front. */
  function fitMax(it) { return clamp(Math.max(it.iw, it.ih) / Math.min(it.iw, it.ih), 1, 3); }
  /* width and height of the fitted photo, counted in fronts (1 = as wide as the front of the magnet) */
  function fitSize(it) {
    var z = clamp(Number(it.fz) || 1, 1, fitMax(it)) * FIT_SHARE, long = Math.max(it.iw, it.ih);
    return { w: it.iw / long * z, h: it.ih / long * z };
  }
  function normalizeFit(it) {
    it.fz = clamp(Number(it.fz) || 1, 1, fitMax(it));
    var s = fitSize(it);
    it.fx = s.w > 1 ? clamp(it.fx == null ? 0.5 : Number(it.fx), 0.5 / s.w, 1 - 0.5 / s.w) : 0.5;
    it.fy = s.h > 1 ? clamp(it.fy == null ? 0.5 : Number(it.fy), 0.5 / s.h, 1 - 0.5 / s.h) : 0.5;
  }
  /* One zoom for the adjust windows, whichever way the photo sits. */
  function zoomMax(it) { return it.fit ? fitMax(it) : 3; }
  function getZoom(it) { return it.fit ? clamp(Number(it.fz) || 1, 1, fitMax(it)) : it.zoom; }
  function setZoom(it, z) {
    if (it.fit) { it.fz = clamp(z, 1, fitMax(it)); normalizeFit(it); }
    else { it.zoom = clamp(z, 1, 3); normalize(it); }
  }
  function drawCrop(g, it, x, y, size) {
    if (it.fit) {
      var F = size * window.SONA.crop.face / window.SONA.crop.photo, s = fitSize(it), w = s.w * F, h = s.h * F;
      var fx = s.w > 1 ? clamp(it.fx == null ? 0.5 : Number(it.fx), 0.5 / s.w, 1 - 0.5 / s.w) : 0.5;
      var fy = s.h > 1 ? clamp(it.fy == null ? 0.5 : Number(it.fy), 0.5 / s.h, 1 - 0.5 / s.h) : 0.5;
      g.save();
      g.fillStyle = '#fff'; g.fillRect(x, y, size, size);
      g.beginPath(); g.rect(x, y, size, size); g.clip();
      var dx = x + size / 2 - fx * w, dy = y + size / 2 - fy * h;
      g.drawImage(it.img, dx, dy, w, h);
      /* Where the photo runs edge to edge across the front, carry it on into the part that rolls over the
         rim by mirroring its last sliver. The front stays exactly as the guest saw it; a magnet cut or
         pressed a hair off-centre then shows a little more photo instead of a white line down one side.
         (The sides with a white bar stay white.) */
      var gl = dx - x, gr = x + size - (dx + w), gt = dy - y, gb = y + size - (dy + h), sw, sh;
      if (s.w >= 1) {
        if (gl > 0.25) { sw = gl / w * it.iw; g.save(); g.translate(dx, 0); g.scale(-1, 1); g.drawImage(it.img, 0, 0, sw, it.ih, 0, dy, gl, h); g.restore(); }
        if (gr > 0.25) { sw = gr / w * it.iw; g.save(); g.translate(dx + w, 0); g.scale(-1, 1); g.drawImage(it.img, it.iw - sw, 0, sw, it.ih, -gr, dy, gr, h); g.restore(); }
      }
      if (s.h >= 1) {
        if (gt > 0.25) { sh = gt / h * it.ih; g.save(); g.translate(0, dy); g.scale(1, -1); g.drawImage(it.img, 0, 0, it.iw, sh, dx, 0, w, gt); g.restore(); }
        if (gb > 0.25) { sh = gb / h * it.ih; g.save(); g.translate(0, dy + h); g.scale(1, -1); g.drawImage(it.img, 0, it.ih - sh, it.iw, sh, dx, -gb, w, gb); g.restore(); }
      }
      g.restore();
      return;
    }
    var r = cropRect(it);
    g.drawImage(it.img, r.sx, r.sy, r.s, r.s, x, y, size, size);
  }
  /* Older phones: small stand-ins for two newer browser features this app uses. */
  if (!Element.prototype.replaceChildren) {
    Element.prototype.replaceChildren = function () {
      while (this.lastChild) this.removeChild(this.lastChild);
      for (var i = 0; i < arguments.length; i++) this.appendChild(arguments[i]);
    };
  }

  function decode(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () { resolve(img.naturalWidth && img.naturalHeight ? img : null); };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }
  /* iPhone-style HEIC photos: most phones hand them over as JPEG, but when one arrives as HEIC
     on a browser that cannot open it, fetch a converter only then. */
  var heicTool = null;
  function loadHeicTool() {
    if (!heicTool) {
      heicTool = new Promise(function (resolve) {
        var el = document.createElement('script');
        el.src = 'https://cdn.jsdelivr.net/npm/heic-to@1.5.2/dist/iife/heic-to.js';
        el.onload = function () { resolve(window.HeicTo || null); };
        el.onerror = function () { heicTool = null; resolve(null); };
        document.head.appendChild(el);
      });
    }
    return heicTool;
  }
  function looksHeic(file) {
    return /hei[cf]/i.test(file.type || '') || /\.(heic|heif)$/i.test(file.name || '') || !file.type;
  }
  async function heicToJpeg(file) {
    try {
      var tool = await loadHeicTool();
      if (!tool) return null;
      var out = await tool({ blob: file, type: 'image/jpeg', quality: 0.95 });
      return Array.isArray(out) ? out[0] : out;
    } catch (err) { return null; }
  }
  function toJpeg(c, q) { return new Promise(function (resolve) { try { c.toBlob(resolve, 'image/jpeg', q); } catch (err) { resolve(null); } }); }
  /* A picture scaled down to at most `px` on its long side, drawn on white. */
  function scaled(img, w, h, px) {
    var k = Math.min(1, px / Math.max(w, h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    var g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }
  /* The light copy a phone edits and previews with: framing is stored as fractions, so it prints the same
     from the full-quality photo. */
  async function workCopy(img) {
    var S = window.SONA || {}, w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (Math.max(w, h) <= (S.workPx || 1600)) return img;
    var c = scaled(img, w, h, S.workPx || 1600), blob = await toJpeg(c, 0.9);
    c.width = c.height = 0;
    return blob ? (await decode(blob)) || img : img;
  }
  /* Opens any photo the browser (or the HEIC converter) can read. Returns the full-quality JPEG that gets
     sent for printing (up to uploadPx on its long side) and a lighter working copy for the screen. */
  async function loadPhoto(file) {
    var img = await decode(file);
    if (!img && looksHeic(file)) {
      var jpeg = await heicToJpeg(file);
      if (jpeg) img = await decode(jpeg);
    }
    if (!img) return null;
    var S = window.SONA || {}, w = img.naturalWidth, h = img.naturalHeight, c;
    try { c = scaled(img, w, h, S.uploadPx || 3000); } catch (err) { return null; }
    /* the upload: high quality, stepping down only if a very busy photo would be too big to send */
    var blob = null, q = S.uploadQuality || 0.92;
    for (var i = 0; i < 3 && (!blob || blob.size > 9.5 * 1024 * 1024); i++) { blob = await toJpeg(c, q); q -= 0.06; }
    var work = null;
    try { var wc = scaled(c, c.width, c.height, S.workPx || 1600); var wb = await toJpeg(wc, 0.9); wc.width = wc.height = 0; work = wb ? await decode(wb) : null; } catch (err) {}
    c.width = c.height = 0;
    URL.revokeObjectURL(img.src);
    if (!blob) return null;
    if (!work) work = await decode(blob);
    if (!work) return null;
    return { img: work, iw: work.naturalWidth, ih: work.naturalHeight, small: Math.min(w, h) < 700, blob: blob };
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /* ---------- overlays (private events) ----------
     An overlay is a picture laid over every magnet. Its place is measured on the FRONT of the magnet:
     cx / cy 0.5 is the centre, and scale 1 makes it as wide as the front (or as tall, for a tall picture). */
  function overlayRect(ov, x, y, size) {
    var f = window.SONA.crop.face / window.SONA.crop.photo, F = size * f, fx = x + (size - F) / 2, fy = y + (size - F) / 2;
    var ar = ov.iw / ov.ih, w = F * ov.scale * (ar >= 1 ? 1 : ar), h = w / ar;
    return { x: fx + ov.cx * F - w / 2, y: fy + ov.cy * F - h / 2, w: w, h: h, F: F };
  }
  /* A photo can carry its own placement of the overlay (os = size, ox / oy = centre, on the front);
     without one it uses the event's. */
  function overlayFor(ov, it) {
    if (!ov || (it && it.ovOff)) return null;   /* the guest took the overlay off this photo */
    if (!it || it.os == null || !isFinite(it.os)) return ov;
    return { img: ov.img, iw: ov.iw, ih: ov.ih, scale: it.os, cx: it.ox == null ? ov.cx : it.ox, cy: it.oy == null ? ov.cy : it.oy };
  }
  /* Start a photo's own placement from the event's, the first time it is moved. */
  function ownOverlay(it, ov) {
    if (it.os == null || !isFinite(it.os)) { it.os = ov.scale; it.ox = ov.cx; it.oy = ov.cy; }
    it.os = clamp(it.os, 0.1, 2); it.ox = clamp(it.ox, -0.5, 1.5); it.oy = clamp(it.oy, -0.5, 1.5);
  }
  /* (x, y, size) is where the printed photo square sits on the canvas. */
  function drawOverlay(g, ov, x, y, size) {
    if (!ov || !ov.img) return;
    var r = overlayRect(ov, x, y, size);
    g.save(); g.beginPath(); g.rect(x, y, size, size); g.clip();
    g.drawImage(ov.img, r.x, r.y, r.w, r.h);
    /* A frame that reaches the edge of the front carries on over the rim: its outermost edge is stretched out
       into the part that rolls behind the magnet, corners too (so a navy border stays plain navy there).
       The front is untouched; a magnet cut or pressed a hair off-centre then shows more frame, not a line of
       photo outside it. Small logos do not reach the edge and are left alone. */
    var fx = x + (size - r.F) / 2, fy = y + (size - r.F) / 2, eps = r.F * 0.004;
    var gl = 0, gr = 0, gt = 0, gb = 0;
    if (r.x <= fx + eps && r.x + r.w >= fx + r.F - eps) { gl = Math.max(0, r.x - x); gr = Math.max(0, x + size - (r.x + r.w)); }
    if (r.y <= fy + eps && r.y + r.h >= fy + r.F - eps) { gt = Math.max(0, r.y - y); gb = Math.max(0, y + size - (r.y + r.h)); }
    /* A frame all the way round: first the whole frame again, a little bigger, into the rim only (outside the front),
       so its outer border reaches the edge of the print. Plain drawImage, which every browser draws the same way;
       the edge stretch below then sharpens the outermost line where the browser allows it. */
    if (gl > 0 && gr > 0 && gt > 0 && gb > 0) {
      var k = size / r.F, mx = x + size / 2, my = y + size / 2;
      g.save(); g.beginPath(); g.rect(x, y, size, size); g.rect(fx + r.F, fy, -r.F, r.F); g.clip();
      g.drawImage(ov.img, mx + (r.x - mx) * k, my + (r.y - my) * k, r.w * k, r.h * k);
      g.restore();
    }
    var e = Math.max(1, Math.min(3, Math.round(ov.iw / 500))), lap = 0.6;   /* how much of the edge to stretch, and a hair of overlap so no seam shows */
    function edge(sx, sy, sw, sh, dx, dy, dw, dh) { if (dw > 0.25 && dh > 0.25) g.drawImage(ov.img, sx, sy, sw, sh, dx, dy, dw, dh); }
    edge(0, 0, e, ov.ih, r.x - gl, r.y, gl + lap, r.h);
    edge(ov.iw - e, 0, e, ov.ih, r.x + r.w - lap, r.y, gr + lap, r.h);
    edge(0, 0, ov.iw, e, r.x, r.y - gt, r.w, gt + lap);
    edge(0, ov.ih - e, ov.iw, e, r.x, r.y + r.h - lap, r.w, gb + lap);
    if (gl && gt) edge(0, 0, e, e, r.x - gl, r.y - gt, gl + lap, gt + lap);
    if (gr && gt) edge(ov.iw - e, 0, e, e, r.x + r.w - lap, r.y - gt, gr + lap, gt + lap);
    if (gl && gb) edge(0, ov.ih - e, e, e, r.x - gl, r.y + r.h - lap, gl + lap, gb + lap);
    if (gr && gb) edge(ov.iw - e, ov.ih - e, e, e, r.x + r.w - lap, r.y + r.h - lap, gr + lap, gb + lap);
    g.restore();
  }
  /* Guests only look at the overlay, so if the careful way of loading fails, the plain way is fine. */
  function loadOverlayImage(url) {
    function attempt(cors) {
      return new Promise(function (resolve) {
        var img = new Image();
        if (cors) img.crossOrigin = 'anonymous';
        img.onload = function () { resolve(img.naturalWidth ? { img: img, iw: img.naturalWidth, ih: img.naturalHeight } : null); };
        img.onerror = function () { resolve(null); };
        img.src = url;
      });
    }
    return attempt(true).then(function (pic) { return pic || attempt(false); });
  }
  function overlayUrl(path) {
    return window.SONA.supabaseUrl + '/storage/v1/object/public/overlays/' + String(path).split('/').map(encodeURIComponent).join('/');
  }

  /* Every picture on screen shows the front of the magnet and nothing else: what you see is what
     faces you once it is pressed. The print is a little larger all round (the template allows for
     it); that extra rolls over the edge, so it is not drawn here. */
  function frontScale() { return window.SONA.crop.photo / window.SONA.crop.face; }
  function drawFront(g, it, ov, n) {
    var full = n * frontScale(), o = (n - full) / 2;
    g.save();
    g.beginPath(); g.rect(0, 0, n, n); g.clip();
    drawCrop(g, it, o, o, full);
    if (ov) drawOverlay(g, overlayFor(ov, it), o, o, full);
    g.restore();
  }

  /* Wires a canvas so one finger drags, two fingers pinch, arrow keys nudge. */
  /* The overlay snaps to the centre of the magnet when it comes close, so a logo can sit exactly in the middle. */
  var SNAP = 0.03;
  function snapCentre(v) { return Math.abs(v - 0.5) < SNAP ? 0.5 : v; }
  /* Centre lines over the front of the magnet (on screen only, never printed). A line turns solid
     and coloured when the overlay sits exactly on it. */
  function drawGuides(g, n, cx, cy) {
    var on = '#E8457A', w = Math.max(2, n / 240);
    g.save();
    [[cx === 0.5, true], [cy === 0.5, false]].forEach(function (k) {
      var hit = k[0], vertical = k[1];
      g.beginPath();
      if (vertical) { g.moveTo(n / 2, 0); g.lineTo(n / 2, n); } else { g.moveTo(0, n / 2); g.lineTo(n, n / 2); }
      g.setLineDash(hit ? [] : [n / 40, n / 60]);
      g.lineWidth = w * 2.2; g.strokeStyle = 'rgba(255,255,255,0.85)'; g.stroke();
      g.lineWidth = w; g.strokeStyle = hit ? on : 'rgba(27,31,59,0.75)'; g.stroke();
    });
    g.restore();
  }
  /* getTarget (optional) returns 'overlay' when the finger should move the overlay instead of the photo. */
  function attachEditor(canvas, getItem, onChange, getOverlay, getTarget) {
    function overlayMode() { var it = getItem(); return !!(getTarget && getTarget() === 'overlay' && getOverlay && getOverlay() && it && !it.ovOff); }
    var pts = new Map(), lastDist = 0, raw = null;
    function draw() {
      var it = getItem(); if (!it) return;
      var g = canvas.getContext('2d'), n = canvas.width;
      g.clearRect(0, 0, n, n);
      drawFront(g, it, getOverlay ? getOverlay() : null, n);
      if (overlayMode()) { var o = overlayFor(getOverlay(), it); drawGuides(g, n, o.cx, o.cy); }
    }
    /* a fitted photo: slide it by a share of its own drawn size, measured on screen */
    function fitMoveBy(it, dxScreen, dyScreen) {
      var F = canvas.getBoundingClientRect().width, s = fitSize(it);   /* the canvas is the front */
      if (!F) return;
      it.fx = (it.fx == null ? 0.5 : it.fx) - dxScreen / (s.w * F);
      it.fy = (it.fy == null ? 0.5 : it.fy) - dyScreen / (s.h * F);
      normalizeFit(it);
    }
    function moveBy(it, dx, dy) {
      var r = cropRect(it);
      it.cx = (r.sx + r.s / 2 + dx) / it.iw;
      it.cy = (r.sy + r.s / 2 + dy) / it.ih;
      normalize(it);
    }
    canvas.addEventListener('pointerdown', function (e) {
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      lastDist = 0; raw = null;
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!pts.has(e.pointerId)) return;
      var it = getItem(); if (!it) return;
      var prev = pts.get(e.pointerId), cur = { x: e.clientX, y: e.clientY };
      pts.set(e.pointerId, cur);
      if (overlayMode()) {
        ownOverlay(it, getOverlay());
        var W = canvas.getBoundingClientRect().width || 1;   /* the canvas is the front of the magnet */
        if (pts.size === 1) {
          /* follow the finger exactly, and show the snapped place, so it can be pulled off the centre again */
          if (!raw) raw = { x: it.ox, y: it.oy };
          raw.x = clamp(raw.x + (cur.x - prev.x) / W, -0.5, 1.5);
          raw.y = clamp(raw.y + (cur.y - prev.y) / W, -0.5, 1.5);
          it.ox = snapCentre(raw.x); it.oy = snapCentre(raw.y);
        } else if (pts.size === 2) {
          raw = null;
          var pair = Array.from(pts.values());
          var gap = Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
          if (lastDist > 0 && gap > 0) it.os = clamp(it.os * gap / lastDist, 0.1, 2);
          lastDist = gap;
        }
      } else if (pts.size === 1) {
        if (it.fit) fitMoveBy(it, cur.x - prev.x, cur.y - prev.y);
        else {
          var k = cropRect(it).s / (canvas.getBoundingClientRect().width * frontScale());
          moveBy(it, -(cur.x - prev.x) * k, -(cur.y - prev.y) * k);
        }
      } else if (pts.size === 2) {
        var two = Array.from(pts.values());
        var dist = Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y);
        if (lastDist > 0 && dist > 0) setZoom(it, getZoom(it) * dist / lastDist);
        lastDist = dist;
      }
      draw(); onChange(it);
    });
    function end(e) { pts.delete(e.pointerId); lastDist = 0; raw = null; }
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('keydown', function (e) {
      var it = getItem(); if (!it) return;
      var step = it.fit ? canvas.getBoundingClientRect().width / 40 : cropRect(it).s / 40;
      var d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!d) return;
      e.preventDefault();
      if (overlayMode()) {
        ownOverlay(it, getOverlay());
        var k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        it.ox = clamp(it.ox + k[0] / 50, -0.5, 1.5); it.oy = clamp(it.oy + k[1] / 50, -0.5, 1.5);
      } else if (it.fit) fitMoveBy(it, -d[0], -d[1]); else moveBy(it, d[0], d[1]);
      draw(); onChange(it);
    });
    return { draw: draw };
  }

  /* ---------- prices ---------- */
  function tiers() { return (window.SONA.prices || []).slice().sort(function (a, b) { return a.qty - b.qty; }); }
  /* The price of n magnets, or null when n is not a size that is sold. */
  function priceFor(n) {
    var list = tiers(), top = list[list.length - 1], i, rest;
    if (!list.length || n < 1) return null;
    for (i = 0; i < list.length; i++) if (list[i].qty === n) return list[i].price;
    if (n > top.qty) { rest = priceFor(n - top.qty); return rest == null ? null : top.price + rest; }
    return null;
  }
  function money(v) { return v == null ? '' : '$' + (Math.round(v * 100) % 100 ? v.toFixed(2) : String(Math.round(v))); }
  /* The nearest sizes that are sold, below and above n, within the event's limit. */
  function nearestPacks(n, max) {
    var down = null, up = null, m;
    for (m = n - 1; m >= 1; m--) if (priceFor(m) != null) { down = m; break; }
    for (m = n + 1; m <= max; m++) if (priceFor(m) != null) { up = m; break; }
    return { down: down, up: up };
  }
  function packs(max) { return tiers().filter(function (t) { return t.pack && t.qty <= max; }); }
  function packSizes(max) { return packs(max).map(function (t) { return t.qty; }); }
  /* When one more magnet completes a pack for only a few dollars, say so. */
  function oneMore(n, max) {
    var now = priceFor(n), next = priceFor(n + 1);
    if (now == null || next == null || n + 1 > max) return null;
    var isPack = tiers().some(function (t) { return t.pack && t.qty === n + 1; });
    return isPack && next - now <= 5 ? { qty: n + 1, extra: next - now, price: next } : null;
  }

  /* ---------- table signs as a one-page PDF ----------
     The sign page is loaded out of sight at full size, drawn to a picture and placed on a Letter page,
     so it prints the same from any phone or computer. Resolves with the PDF's bytes. */
  function signPdf(href) {
    return new Promise(function (resolve, reject) {
      var f = document.createElement('iframe'), done = false;
      f.setAttribute('aria-hidden', 'true'); f.setAttribute('tabindex', '-1'); f.title = 'sign';
      f.style.cssText = 'position:fixed;left:-12000px;top:0;width:900px;height:1100px;border:0;opacity:0;pointer-events:none';
      var timer = setTimeout(function () { finish(new Error('SIGN_TIMEOUT')); }, 45000);
      function finish(err, buf) {
        if (done) return; done = true; clearTimeout(timer);
        setTimeout(function () { if (f.parentNode) f.parentNode.removeChild(f); }, 0);
        if (err) reject(err); else resolve(buf);
      }
      f.onload = function () {
        var w = f.contentWindow;
        if (!w || !w.SonaSign) { finish(new Error('SIGN_LOAD')); return; }
        w.SonaSign.pdf().then(function (buf) { finish(null, buf); }, function (err) { finish(err || new Error('SIGN_PDF')); });
      };
      f.onerror = function () { finish(new Error('SIGN_LOAD')); };
      f.src = href + (href.indexOf('?') >= 0 ? '&' : '?') + 'embed=1';
      document.body.appendChild(f);
    });
  }

  window.SonaCommon = { decode: decode, workCopy: workCopy, signPdf: signPdf, fitMax: fitMax, normalizeFit: normalizeFit, zoomMax: zoomMax, getZoom: getZoom, setZoom: setZoom, drawFront: drawFront, overlayRect: overlayRect, drawOverlay: drawOverlay, overlayFor: overlayFor, ownOverlay: ownOverlay, snapCentre: snapCentre, drawGuides: drawGuides, loadOverlayImage: loadOverlayImage, overlayUrl: overlayUrl, clamp: clamp, cropRect: cropRect, normalize: normalize, drawCrop: drawCrop, loadPhoto: loadPhoto, priceFor: priceFor, money: money, nearestPacks: nearestPacks, packs: packs, packSizes: packSizes, oneMore: oneMore, uuid: uuid, attachEditor: attachEditor };
})();
