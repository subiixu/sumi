// Sumi: an edgeless canvas for sending sketches to Nayo.
// The sketch is one ordered list of items (screenshots, marks, text) in canvas
// units. Zoom and pan are only the view: view = {x, y, z} is the canvas point
// at the board's top-left and the zoom (1 = 100%). Screenshot image data lives
// outside the items, in `shots` (id -> {src, img}), so the state stays small.
// window.Sumi exposes the model for the save, select and send code.
(function () {
  "use strict";

  var STROKE = 3;
  var TEXT_SIZE = 18;
  var TEXT_LINE = 24;
  var PAD = 24;
  var MAX_SIDE = 2400;
  var MAX_PNG = 5 * 1024 * 1024;
  var CLEARED_FOR = 4000;
  var COLOURS = ["green", "blue", "orange", "red"];
  var MARKS = ["pen", "arrow", "line", "box", "circle", "text"];
  var Z_MIN = 0.1, Z_MAX = 4;
  var STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
  var FIT_PAD = 40; // screen px around everything when fitting
  var NUDGE = 24; // canvas units a new screenshot moves while it would sit on another
  var DOT = 20; // dot grid spacing in canvas units
  var ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
  var SRC_RE = /^data:image\/(png|jpeg|gif|webp);base64,/;

  var $ = function (s) { return document.querySelector(s); };
  var body = document.body;
  var board = $("#board");
  var canvas = $("#canvas");
  var ctx = canvas.getContext("2d");
  var emptyEl = $("#empty");
  var textEdit = $("#textEdit");
  var note = $("#note");
  var sendBtn = $("#send");
  var statusEl = $("#status");
  var fileInput = $("#file");
  var selLabel = $("#selLabel");

  // ---------- Icons ----------
  document.querySelectorAll("[data-icon]").forEach(function (el) {
    var p = window.SUMI_ICONS && window.SUMI_ICONS[el.getAttribute("data-icon")];
    if (p) el.insertAdjacentHTML("afterbegin", '<svg class="i" viewBox="0 0 24 24" fill="none" aria-hidden="true">' + p + "</svg>");
  });

  // ---------- Model ----------
  // items: shots first (always below), then marks and text in drawing order.
  // Committed items are never mutated: every change builds a new array, so
  // undo/redo can keep plain references.
  var items = [];
  var shots = new Map(); // id -> {src, img, mips}; kept after removal so undo restores it
  var view = { x: 0, y: 0, z: 1 };
  var needFit = true; // fit once the board has a size
  var undoStack = [];
  var redoStack = [];
  var listeners = [];
  var viewListeners = [];
  var tool = "select";
  var colour = "green";
  var live = null; // the mark being drawn
  var locked = false;
  var W = 0, H = 0, dpr = 1;
  var blocked = false; // Send off until the next change (after the hourly limit)
  var erased = null; // ids the eraser has touched during a drag
  var selected = new Set(); // ids picked with the Select tool (not part of undo or the state)
  var selListeners = [];
  var drag = null; // Select tool gesture: {kind: "move" | "box" | "resize", …}

  function newId() {
    var id;
    do {
      var a = new Uint8Array(6);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
      else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
      id = Array.prototype.map.call(a, function (b) { return (b % 36).toString(36); }).join("") + Date.now().toString(36).slice(-2);
    } while (items.some(function (it) { return it.id === id; }) || shots.has(id));
    return id;
  }
  // Screenshots below every mark and text; otherwise the order is kept.
  function ordered(list) {
    return list.filter(function (it) { return it.t === "shot"; })
      .concat(list.filter(function (it) { return it.t !== "shot"; }));
  }
  function commitItems(next) {
    undoStack.push(items);
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
    items = ordered(next);
    changed();
  }
  function undo() {
    if (!undoStack.length || locked) return;
    redoStack.push(items);
    items = undoStack.pop();
    changed();
  }
  function redo() {
    if (!redoStack.length || locked) return;
    undoStack.push(items);
    items = redoStack.pop();
    changed();
  }
  // One step, no confirm; "Cleared. Undo" shows for 4 s and goes on the next change.
  function clearAll() {
    if (locked || !items.length) return;
    commitItems([]);
    showCleared(true);
  }
  var clearedEl = $("#cleared"), clearedTimer = 0;
  function showCleared(on) {
    clearTimeout(clearedTimer); clearedTimer = 0;
    if (!clearedEl) return;
    clearedEl.hidden = !on;
    if (on && $("#restored")) $("#restored").hidden = true; // same spot
    if (on) clearedTimer = setTimeout(function () { clearedEl.hidden = true; }, CLEARED_FOR);
  }
  if (clearedEl) clearedEl.addEventListener("click", function (e) {
    if (!e.target.closest("[data-act=undo-clear]")) return;
    e.preventDefault();
    undo();
  });
  function isEmpty() { return !items.length; }
  function changed() {
    showCleared(false);
    pruneSelection();
    blocked = false;
    refreshUi();
    render();
    emitChange();
  }
  function emitChange() {
    var s = getState();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](s); } catch (e) { console.error(e); }
    }
  }
  function getView() { return { x: r2(view.x), y: r2(view.y), z: Math.round(view.z * 10000) / 10000 }; }
  function getState() {
    return JSON.parse(JSON.stringify({ v: 2, items: items, view: getView() }));
  }
  // Accepts a v2 state {v:2, items, view} or a 0.2 state {marks, picture}.
  // A v2 view is applied if present; otherwise the canvas is fitted.
  function setState(json) {
    var s = typeof json === "string" ? JSON.parse(json) : json || {};
    var next = [], ids = {};
    function take(it) {
      if (!it.id || !ID_RE.test(it.id) || ids[it.id]) it.id = newId();
      ids[it.id] = true;
      next.push(it);
    }
    if (Array.isArray(s.items)) {
      s.items.forEach(function (raw) { var it = cleanItem(raw); if (it) take(it); });
    } else {
      // 0.2: the picture becomes one screenshot, marks keep their positions; white is now green.
      var p = s.picture;
      if (p && typeof p.src === "string" && SRC_RE.test(p.src) && num(p.x) && num(p.y) && p.w > 0 && p.h > 0) {
        var shot = { id: newId(), t: "shot", x: p.x, y: p.y, w: p.w, h: p.h, nw: p.w, nh: p.h };
        take(shot);
        loadShot(shot.id, p.src, function (img) { shot.nw = img.naturalWidth; shot.nh = img.naturalHeight; });
      }
      (Array.isArray(s.marks) ? s.marks : []).forEach(function (m) {
        if (!m || typeof m !== "object") return;
        var c = Object.assign({}, m, { c: m.c === "white" ? "green" : m.c });
        delete c.id;
        c = cleanItem(c);
        if (c) take(c);
      });
    }
    items = ordered(next);
    // Forget images nothing refers to any more (history starts again here).
    shots.forEach(function (_, id) { if (!ids[id]) shots.delete(id); });
    undoStack = []; redoStack = [];
    cancelText();
    live = null; erased = null;
    if (s.view && validView(s.view)) setView(s.view); else fit();
    changed();
  }
  function num(n) { return typeof n === "number" && isFinite(n); }
  function pt(p) { return Array.isArray(p) && p.length >= 2 && num(p[0]) && num(p[1]); }
  function validView(v) { return v && num(v.x) && num(v.y) && num(v.z) && v.z > 0; }
  // A clean copy of a stored item with only the known fields, or null.
  function cleanItem(m) {
    if (!m || typeof m !== "object" || (m.t !== "shot" && MARKS.indexOf(m.t) < 0)) return null;
    var out = { id: typeof m.id === "string" ? m.id : "", t: m.t };
    if (m.t === "shot") {
      if (!(num(m.x) && num(m.y) && m.w > 0 && m.h > 0 && num(m.w) && num(m.h))) return null;
      out.x = m.x; out.y = m.y; out.w = m.w; out.h = m.h;
      out.nw = num(m.nw) && m.nw > 0 ? m.nw : m.w;
      out.nh = num(m.nh) && m.nh > 0 ? m.nh : m.h;
      return out;
    }
    if (COLOURS.indexOf(m.c) < 0) return null;
    out.c = m.c;
    switch (m.t) {
      case "pen":
        if (!(Array.isArray(m.pts) && m.pts.length > 0 && m.pts.every(pt))) return null;
        out.pts = m.pts.map(function (p) { return [p[0], p[1]]; });
        return out;
      case "line": case "arrow":
        if (!(pt(m.a) && pt(m.b))) return null;
        out.a = [m.a[0], m.a[1]]; out.b = [m.b[0], m.b[1]];
        return out;
      case "box": case "circle":
        if (!(num(m.x) && num(m.y) && num(m.w) && num(m.h))) return null;
        out.x = m.x; out.y = m.y; out.w = m.w; out.h = m.h;
        return out;
      case "text":
        if (!(num(m.x) && num(m.y) && typeof m.s === "string" && m.s.length > 0)) return null;
        out.x = m.x; out.y = m.y; out.s = m.s;
        return out;
    }
    return null;
  }
  function r1(n) { return Math.round(n * 10) / 10; }
  function r2(n) { return Math.round(n * 100) / 100; }
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

  // ---------- Screenshot images ----------
  // Loads src into shots[id]. onLoad gets the image; a src that fails to load
  // drops the screenshot from the canvas (no error shown) and onFail runs.
  function loadShot(id, src, onLoad, onFail) {
    var img = new Image();
    var entry = { src: src, img: img, mips: [] };
    shots.set(id, entry);
    img.onload = function () {
      if (shots.get(id) !== entry) return;
      if (onLoad) onLoad(img);
      render();
    };
    img.onerror = function () {
      if (shots.get(id) !== entry) return;
      shots.delete(id);
      dropShot(id);
      if (onFail) onFail();
    };
    img.src = src;
    return entry;
  }
  // A screenshot whose image can't be had leaves the canvas and the history.
  function dropShot(id) {
    function keep(list) { return list.filter(function (it) { return it.id !== id; }); }
    var before = items.length;
    items = keep(items);
    undoStack = undoStack.map(keep);
    redoStack = redoStack.map(keep);
    if (items.length !== before) changed();
  }
  function ready(entry) { return entry && entry.img.complete && entry.img.naturalWidth > 0; }
  // The image to draw for a shot shown `px` device pixels wide: the original,
  // or a halved copy (built once, on demand) while it's still at least that wide.
  function shotImage(entry, px) {
    var src = entry.img, w = entry.img.naturalWidth, h = entry.img.naturalHeight;
    for (var l = 0; l < 8; l++) {
      var nw = Math.ceil(w / 2), nh = Math.ceil(h / 2);
      if (nw < px || nw < 32 || nh < 32) break;
      if (!entry.mips[l]) {
        var c = document.createElement("canvas");
        c.width = nw; c.height = nh;
        var cx = c.getContext("2d");
        cx.imageSmoothingQuality = "high";
        cx.drawImage(src, 0, 0, nw, nh);
        entry.mips[l] = c;
      }
      src = entry.mips[l]; w = nw; h = nh;
    }
    return src;
  }

  // ---------- Colours & fonts ----------
  var css = { glow: {} };
  var probe = document.createElement("canvas").getContext("2d");
  function withAlpha(col, a) {
    probe.fillStyle = "#000";
    probe.fillStyle = col;
    var v = String(probe.fillStyle);
    if (v[0] === "#" && v.length === 7) {
      return "rgba(" + parseInt(v.slice(1, 3), 16) + "," + parseInt(v.slice(3, 5), 16) + "," + parseInt(v.slice(5, 7), 16) + "," + a + ")";
    }
    var m = v.match(/[\d.]+/g);
    return m && m.length >= 3 ? "rgba(" + m[0] + "," + m[1] + "," + m[2] + "," + a + ")" : col;
  }
  function readCss() {
    var cs = getComputedStyle(document.documentElement);
    COLOURS.forEach(function (c) {
      css[c] = cs.getPropertyValue("--sc-" + c).trim() || (c === "green" ? "#a6f2c9" : "#ecedef");
      css.glow[c] = withAlpha(css[c], 0.5);
    });
    css.board = cs.getPropertyValue("--sc-board").trim() || "#121417";
    css.dot = cs.getPropertyValue("--sc-dot").trim() || "#23272d";
    css.mono = cs.getPropertyValue("--sc-mono").trim() || "ui-monospace, Menlo, monospace";
    css.select = cs.getPropertyValue("--sc-select").trim() || "#6ea8fe";
    css.handle = cs.getPropertyValue("--sc-text").trim() || "#ecedef";
    bounds = new WeakMap();
  }
  function font() { return TEXT_SIZE + "px " + css.mono; }

  // ---------- Drawing ----------
  function drawMark(c, m, glow) {
    c.strokeStyle = c.fillStyle = css[m.c] || css.green;
    c.shadowColor = css.glow[m.c] || "transparent";
    c.shadowBlur = glow;
    c.lineWidth = STROKE;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    if (m.t === "pen") {
      var p = m.pts;
      if (p.length === 1) { c.arc(p[0][0], p[0][1], STROKE / 2, 0, Math.PI * 2); c.fill(); return; }
      c.moveTo(p[0][0], p[0][1]);
      for (var i = 1; i < p.length - 1; i++) {
        c.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
      }
      c.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
      c.stroke();
    } else if (m.t === "line" || m.t === "arrow") {
      c.moveTo(m.a[0], m.a[1]);
      c.lineTo(m.b[0], m.b[1]);
      if (m.t === "arrow") arrowHead(m).forEach(function (h) { c.moveTo(m.b[0], m.b[1]); c.lineTo(h[0], h[1]); });
      c.stroke();
    } else if (m.t === "box") {
      var b = norm(m);
      c.roundRect ? c.roundRect(b.x, b.y, b.w, b.h, 2) : c.rect(b.x, b.y, b.w, b.h);
      c.stroke();
    } else if (m.t === "circle") {
      var e = norm(m);
      c.ellipse(e.x + e.w / 2, e.y + e.h / 2, Math.max(e.w / 2, 0.5), Math.max(e.h / 2, 0.5), 0, 0, Math.PI * 2);
      c.stroke();
    } else if (m.t === "text") {
      c.font = font();
      c.textBaseline = "middle";
      c.fillText(m.s, m.x, m.y + TEXT_LINE / 2);
    }
  }
  function drawShot(c, it, px, full) {
    var entry = shots.get(it.id);
    if (ready(entry)) {
      c.drawImage(full ? entry.img : shotImage(entry, it.w * px), it.x, it.y, it.w, it.h);
    } else {
      // Not loaded yet (or supplied later through setShot): a faint frame where it goes.
      c.save();
      c.strokeStyle = css.dot;
      c.lineWidth = 1 / px;
      c.strokeRect(it.x, it.y, it.w, it.h);
      c.restore();
    }
  }
  function arrowHead(m) {
    var ang = Math.atan2(m.b[1] - m.a[1], m.b[0] - m.a[0]);
    var len = Math.min(16, Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) * 0.5);
    return [-0.5, 0.5].map(function (d) {
      return [m.b[0] - len * Math.cos(ang + d), m.b[1] - len * Math.sin(ang + d)];
    });
  }
  function norm(m) {
    return { x: Math.min(m.x, m.x + m.w), y: Math.min(m.y, m.y + m.h), w: Math.abs(m.w), h: Math.abs(m.h) };
  }
  function overlaps(a, b) {
    return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
  }
  // Paints the items onto c, whose transform already maps canvas units.
  // o.rect: only items meeting this canvas rect are drawn (null: all).
  // o.px: device pixels per canvas unit. o.glow: shadow blur in device px.
  // o.full: draw screenshots from their originals (export).
  function paint(c, o) {
    c.imageSmoothingQuality = "high";
    var slack = STROKE + 4 / o.px;
    var list = (!o.full && drag && drag.preview) || items;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (erased && erased.has(it.id)) continue; // already gone from view while erasing
      if (o.only && !o.only.has(it.id)) continue; // export of a selected part
      if (o.rect) {
        var b = cachedBounds(it);
        if (!overlaps(o.rect, { x: b.x - slack, y: b.y - slack, w: b.w + 2 * slack, h: b.h + 2 * slack })) continue;
      }
      if (it.t === "shot") drawShot(c, it, o.px, o.full);
      else drawMark(c, it, o.glow);
    }
    if (live && live.t !== "eraser") drawMark(c, live, o.glow);
    c.shadowBlur = 0;
    c.shadowColor = "transparent";
  }
  var queued = false;
  function render() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      var s = dpr * view.z;
      ctx.setTransform(s, 0, 0, s, -view.x * s, -view.y * s);
      paint(ctx, {
        rect: { x: view.x, y: view.y, w: W / view.z, h: H / view.z },
        px: s,
        glow: 2 * dpr * Math.min(1, view.z),
        full: false,
      });
      paintSelection();
    });
  }
  function resize() {
    var r = board.getBoundingClientRect();
    var oldW = W, oldH = H;
    W = r.width; H = r.height; dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    if (!W || !H) return;
    if (needFit) fit();
    else if (oldW && oldH) {
      // Keep the canvas point at the centre where it was.
      setViewRaw(view.x + (oldW - W) / (2 * view.z), view.y + (oldH - H) / (2 * view.z), view.z);
    }
    render();
  }

  // ---------- View: zoom and pan ----------
  function setViewRaw(x, y, z) {
    if (!(num(x) && num(y) && num(z))) return;
    z = clamp(z, Z_MIN, Z_MAX);
    if (x === view.x && y === view.y && z === view.z) return;
    view = { x: x, y: y, z: z };
    viewChanged();
  }
  function setView(v) {
    if (!validView(v)) return;
    needFit = false;
    setViewRaw(v.x, v.y, v.z);
  }
  var viewQueued = false;
  function viewChanged() {
    placeText();
    paintDots();
    refreshZoomUi();
    render();
    if (viewQueued) return;
    viewQueued = true;
    requestAnimationFrame(function () {
      viewQueued = false;
      var v = getView();
      for (var i = 0; i < viewListeners.length; i++) {
        try { viewListeners[i](v); } catch (e) { console.error(e); }
      }
    });
  }
  // The board's dot grid follows the view (spacing kept between 10 and 40 screen px).
  function paintDots() {
    var step = DOT * view.z;
    while (step < 10) step *= 2;
    while (step > 40) step /= 2;
    var ox = -view.x * view.z, oy = -view.y * view.z;
    board.style.backgroundSize = step + "px " + step + "px";
    board.style.backgroundPosition = (((ox % step) + step) % step) + "px " + (((oy % step) + step) % step) + "px";
  }
  // Zoom to z keeping the canvas point under screen point (sx, sy) in place.
  function zoomAt(z, sx, sy) {
    z = clamp(z, Z_MIN, Z_MAX);
    var cx = sx / view.z + view.x, cy = sy / view.z + view.y;
    needFit = false;
    setViewRaw(cx - sx / z, cy - sy / z, z);
  }
  function panBy(dx, dy) { // screen px
    needFit = false;
    setViewRaw(view.x + dx / view.z, view.y + dy / view.z, view.z);
  }
  function canZoomIn() { return view.z < Z_MAX - 1e-6; }
  function canZoomOut() { return view.z > Z_MIN + 1e-6; }
  function zoomIn() {
    for (var i = 0; i < STEPS.length; i++) if (STEPS[i] > view.z * 1.001) return zoomAt(STEPS[i], W / 2, H / 2);
  }
  function zoomOut() {
    for (var i = STEPS.length - 1; i >= 0; i--) if (STEPS[i] < view.z * 0.999) return zoomAt(STEPS[i], W / 2, H / 2);
  }
  // Everything in view with padding, never past 100%; empty: 100% with the origin in the middle.
  function fit() {
    if (!W || !H) { needFit = true; return; }
    needFit = false;
    var b = itemsBounds();
    if (!b) return setViewRaw(-W / 2, -H / 2, 1);
    var z = Math.min(1,
      b.w > 0 ? (W - 2 * FIT_PAD) / b.w : 1,
      b.h > 0 ? (H - 2 * FIT_PAD) / b.h : 1);
    z = clamp(z, Z_MIN, Z_MAX);
    setViewRaw(b.x + b.w / 2 - W / (2 * z), b.y + b.h / 2 - H / (2 * z), z);
  }
  // Bounds of every item, or only of the ids in `only` (a Set) when given; null when none.
  function itemsBounds(only) {
    var list = only ? items.filter(function (it) { return only.has(it.id); }) : items;
    if (!list.length) return null;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    list.forEach(function (it) {
      var b = cachedBounds(it), m = it.t === "shot" ? 0 : STROKE / 2;
      x0 = Math.min(x0, b.x - m); y0 = Math.min(y0, b.y - m);
      x1 = Math.max(x1, b.x + b.w + m); y1 = Math.max(y1, b.y + b.h + m);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // ---------- Bounds & hit testing ----------
  var bounds = new WeakMap(); // item -> bounds (items are immutable once committed)
  function cachedBounds(it) {
    var b = bounds.get(it);
    if (!b) { b = boundsOf(it); bounds.set(it, b); }
    return b;
  }
  function textWidth(s) { ctx.save(); ctx.font = font(); var w = ctx.measureText(s).width; ctx.restore(); return w; }
  // The item's geometry bounds in canvas units {x, y, w, h} (stroke width not included).
  function boundsOf(m) {
    var xs, ys;
    if (m.t === "shot") return { x: m.x, y: m.y, w: m.w, h: m.h };
    if (m.t === "pen") { xs = m.pts.map(function (p) { return p[0]; }); ys = m.pts.map(function (p) { return p[1]; }); }
    else if (m.t === "line") { xs = [m.a[0], m.b[0]]; ys = [m.a[1], m.b[1]]; }
    else if (m.t === "arrow") { var h = arrowHead(m); xs = [m.a[0], m.b[0], h[0][0], h[1][0]]; ys = [m.a[1], m.b[1], h[0][1], h[1][1]]; }
    else if (m.t === "text") { return { x: m.x, y: m.y, w: textWidth(m.s), h: TEXT_LINE }; }
    else { return norm(m); }
    var x = Math.min.apply(null, xs), y = Math.min.apply(null, ys);
    return { x: x, y: y, w: Math.max.apply(null, xs) - x, h: Math.max.apply(null, ys) - y };
  }
  function distSeg(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var l = dx * dx + dy * dy;
    var t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  }
  function minDistPath(p, pts, closed) {
    if (pts.length === 1) return Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]);
    var d = Infinity;
    for (var i = 0; i < pts.length - 1; i++) d = Math.min(d, distSeg(p, pts[i], pts[i + 1]));
    if (closed) d = Math.min(d, distSeg(p, pts[pts.length - 1], pts[0]));
    return d;
  }
  function inRect(p, b, r) {
    return p[0] >= b.x - r && p[0] <= b.x + b.w + r && p[1] >= b.y - r && p[1] <= b.y + b.h + r;
  }
  // Does item m pass within r canvas units of point p? Shots and text: inside their box.
  function hits(m, p, r) {
    if (m.t === "shot" || m.t === "text") return inRect(p, cachedBounds(m), m.t === "shot" ? 0 : r);
    if (!inRect(p, cachedBounds(m), r + STROKE)) return false;
    if (m.t === "pen") return minDistPath(p, m.pts) <= r;
    if (m.t === "line" || m.t === "arrow") {
      if (distSeg(p, m.a, m.b) <= r) return true;
      return m.t === "arrow" && arrowHead(m).some(function (h) { return distSeg(p, m.b, h) <= r; });
    }
    var n = norm(m), pts;
    if (m.t === "box") pts = [[n.x, n.y], [n.x + n.w, n.y], [n.x + n.w, n.y + n.h], [n.x, n.y + n.h]];
    else {
      pts = [];
      for (var i = 0; i < 48; i++) {
        var a = (i / 48) * Math.PI * 2;
        pts.push([n.x + n.w / 2 + (Math.cos(a) * n.w) / 2, n.y + n.h / 2 + (Math.sin(a) * n.h) / 2]);
      }
    }
    return minDistPath(p, pts, true) <= r;
  }
  // The topmost item under canvas point p ([x, y]), within a few screen px for marks; or null.
  function hitItem(p, slop) {
    var r = (slop == null ? 6 : slop) / view.z;
    for (var i = items.length - 1; i >= 0; i--) if (hits(items[i], p, r)) return items[i];
    return null;
  }

  // ---------- Pointer input ----------
  function screenPoint(e) {
    var r = board.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  function toCanvas(s) { return [r1(s[0] / view.z + view.x), r1(s[1] / view.z + view.y)]; }
  function canvasPoint(e) { return toCanvas(screenPoint(e)); }
  function shapeFrom(start, p, shift) {
    var w = p[0] - start[0], h = p[1] - start[1];
    if (shift) {
      var s = Math.max(Math.abs(w), Math.abs(h));
      w = (w < 0 ? -1 : 1) * s; h = (h < 0 ? -1 : 1) * s;
    }
    return { x: start[0], y: start[1], w: r1(w), h: r1(h) };
  }
  var start = null;
  var pan = null; // {cx, cy, vx, vy} while Space- or middle-dragging
  var spaceDown = false;
  function setPanCursor() {
    canvas.style.cursor = pan ? "grabbing" : spaceDown ? "grab" : selectCursor;
  }

  canvas.addEventListener("pointerdown", function (e) {
    if (spaceDown || e.button === 1) {
      e.preventDefault();
      pan = { cx: e.clientX, cy: e.clientY, vx: view.x, vy: view.y };
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      setPanCursor();
      return;
    }
    if (locked || e.button !== 0) return;
    var p = canvasPoint(e);
    if (tool === "text") {
      e.preventDefault();
      if (!textEdit.hidden) { finishText(); return; }
      openText(p);
      return;
    }
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    if (tool === "select") { selectDown(e, p); return; }
    start = p;
    if (tool === "pen") live = { id: newId(), t: "pen", c: colour, pts: [p] };
    else if (tool === "line" || tool === "arrow") live = { id: newId(), t: tool, c: colour, a: p, b: p };
    else if (tool === "box" || tool === "circle") live = Object.assign({ id: newId(), t: tool, c: colour }, shapeFrom(p, p, false));
    else if (tool === "eraser") { live = { t: "eraser" }; erased = new Set(); eraseAt(p); }
    refreshUi();
    render();
  });
  canvas.addEventListener("pointermove", function (e) {
    if (pan) {
      needFit = false;
      setViewRaw(pan.vx - (e.clientX - pan.cx) / view.z, pan.vy - (e.clientY - pan.cy) / view.z, view.z);
      return;
    }
    if (tool === "select") { selectMove(e); return; }
    if (!live) return;
    var p = canvasPoint(e);
    if (live.t === "pen") {
      var last = live.pts[live.pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 2 / view.z) live.pts.push(p);
    } else if (live.t === "line" || live.t === "arrow") live.b = p;
    else if (live.t === "box" || live.t === "circle") Object.assign(live, shapeFrom(start, p, e.shiftKey));
    else if (live.t === "eraser") eraseAt(p);
    render();
  });
  function endPointer() {
    if (pan) { pan = null; setPanCursor(); return; }
    if (drag) { selectUp(); return; }
    if (!live) return;
    var m = live;
    live = null;
    if (m.t === "eraser") {
      var gone = erased;
      erased = null;
      if (gone.size) commitItems(items.filter(function (it) { return !gone.has(it.id); }));
      else render();
      return;
    }
    var keep = true;
    if (m.t === "line" || m.t === "arrow") keep = Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) > 3 / view.z;
    else if (m.t === "box" || m.t === "circle") keep = Math.abs(m.w) > 3 / view.z || Math.abs(m.h) > 3 / view.z;
    if (keep) commitItems(items.concat([m]));
    else { refreshUi(); render(); }
  }
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("lostpointercapture", endPointer);

  // The eraser removes whole marks it touches (never a screenshot); one Undo step on release.
  function eraseAt(p) {
    var r = 8 / view.z;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.t !== "shot" && !erased.has(it.id) && hits(it, p, r)) erased.add(it.id);
    }
  }

  // ---------- Select and move ----------
  // Click picks the top item, Shift-click toggles it, a drag on empty space
  // draws a selection box (pan is Space + drag, middle drag or two-finger
  // scroll). Dragging a selected item moves the selection (one commit on
  // release); a single selected screenshot has corner handles that resize it
  // around the opposite corner, keeping its shape.
  var MIN_SIDE = 24; // canvas units
  var HANDLE = 8; // screen px
  var selectCursor = "";
  function byId(list) {
    var m = new Map();
    list.forEach(function (it) { m.set(it.id, it); });
    return m;
  }
  function selectedIds() {
    return items.filter(function (it) { return selected.has(it.id); }).map(function (it) { return it.id; });
  }
  function emitSelect() {
    var ids = selectedIds();
    if (!locked) setIdleLabel(); // "Send selection" while anything is selected
    for (var i = 0; i < selListeners.length; i++) {
      try { selListeners[i](ids.slice()); } catch (e) { console.error(e); }
    }
  }
  function setSelection(ids, quiet) {
    var next = new Set(ids);
    var same = next.size === selected.size && selectedIds().every(function (id) { return next.has(id); });
    selected = next;
    render();
    if (!same && !quiet) emitSelect();
    return !same;
  }
  // Ids that left the canvas (undo, redo, setState, a lost screenshot) leave the selection.
  function pruneSelection() {
    if (!selected.size) return;
    var have = byId(items), gone = false;
    selected.forEach(function (id) { if (!have.has(id)) { selected.delete(id); gone = true; } });
    if (gone) emitSelect();
  }
  function moveItem(it, dx, dy) {
    var o = Object.assign({}, it);
    function mp(q) { return [r1(q[0] + dx), r1(q[1] + dy)]; }
    if (it.t === "pen") o.pts = it.pts.map(mp);
    else if (it.t === "line" || it.t === "arrow") { o.a = mp(it.a); o.b = mp(it.b); }
    else { o.x = r1(it.x + dx); o.y = r1(it.y + dy); }
    return o;
  }
  function moved(dx, dy) {
    return items.map(function (it) { return selected.has(it.id) ? moveItem(it, dx, dy) : it; });
  }
  // The one selected screenshot (handles and the size label), or null.
  function soleShot(list) {
    if (selected.size !== 1) return null;
    var id = selected.values().next().value;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].t === "shot" ? list[i] : null;
    return null;
  }
  function toScreen(x, y) { return [(x - view.x) * view.z, (y - view.y) * view.z]; }
  // Corners in screen px: nw, ne, sw, se.
  function corners(it) {
    var a = toScreen(it.x, it.y), b = toScreen(it.x + it.w, it.y + it.h);
    return { nw: [a[0], a[1]], ne: [b[0], a[1]], sw: [a[0], b[1]], se: [b[0], b[1]] };
  }
  function handleAt(s) {
    var it = soleShot(items);
    if (!it) return null;
    var c = corners(it), r = HANDLE / 2 + 3;
    for (var k in c) if (Math.abs(s[0] - c[k][0]) <= r && Math.abs(s[1] - c[k][1]) <= r) return { it: it, corner: k };
    return null;
  }
  function selectDown(e, p) {
    var s = screenPoint(e);
    var h = handleAt(s);
    if (h) {
      var it = h.it;
      var ax = h.corner[1] === "w" ? it.x + it.w : it.x;
      var ay = h.corner[0] === "n" ? it.y + it.h : it.y;
      drag = { kind: "resize", it: it, corner: h.corner, ax: ax, ay: ay, preview: null };
      return;
    }
    var hit = hitItem(p);
    if (hit && e.shiftKey) {
      var ids = selectedIds();
      if (selected.has(hit.id)) ids = ids.filter(function (id) { return id !== hit.id; });
      else ids.push(hit.id);
      setSelection(ids);
      drag = { kind: "none" };
      return;
    }
    if (hit) {
      var was = selected.has(hit.id);
      if (!was) setSelection([hit.id]);
      drag = { kind: "move", sx: s[0], sy: s[1], start: p, dx: 0, dy: 0, preview: null, pick: was ? hit.id : null };
      updateCursor(s);
      return;
    }
    var before = selectedIds();
    var base = e.shiftKey ? before : [];
    setSelection(base, true);
    drag = { kind: "box", start: p, cur: p, base: base, before: before };
    render();
  }
  function selectMove(e) {
    var s = screenPoint(e);
    if (!drag) { updateCursor(s); return; }
    var p = canvasPoint(e);
    if (drag.kind === "move") {
      if (!drag.preview && Math.hypot(s[0] - drag.sx, s[1] - drag.sy) < 3) return;
      drag.dx = r1(p[0] - drag.start[0]);
      drag.dy = r1(p[1] - drag.start[1]);
      drag.preview = moved(drag.dx, drag.dy);
      render();
    } else if (drag.kind === "box") {
      drag.cur = p;
      var r = norm({ x: drag.start[0], y: drag.start[1], w: p[0] - drag.start[0], h: p[1] - drag.start[1] });
      var ids = drag.base.slice();
      items.forEach(function (it) {
        if (ids.indexOf(it.id) < 0 && overlaps(r, cachedBounds(it))) ids.push(it.id);
      });
      setSelection(ids, true);
    } else if (drag.kind === "resize") {
      var it = drag.it, ratio = it.w / it.h;
      var w = Math.max(Math.abs(p[0] - drag.ax), Math.abs(p[1] - drag.ay) * ratio);
      var h = w / ratio;
      var k = Math.max(MIN_SIDE / w, MIN_SIDE / h, 1); // the shorter side stays at least MIN_SIDE
      w = r1(w * k); h = r1(h * k);
      var next = Object.assign({}, it, {
        w: w, h: h,
        x: r1(drag.corner[1] === "w" ? drag.ax - w : drag.ax),
        y: r1(drag.corner[0] === "n" ? drag.ay - h : drag.ay),
      });
      drag.next = next;
      drag.preview = items.map(function (x) { return x.id === it.id ? next : x; });
      render();
    }
  }
  function selectUp() {
    var d = drag;
    drag = null;
    if (d.kind === "move") {
      if (d.preview && (d.dx || d.dy)) commitItems(moved(d.dx, d.dy));
      else if (!d.preview && d.pick) setSelection([d.pick]); // a plain click inside a selection picks just that item
      else render();
    } else if (d.kind === "box") {
      // The box already set the selection live; tell listeners once, if it changed.
      var now = selectedIds();
      render();
      if (now.length !== d.before.length || now.some(function (id, i) { return id !== d.before[i]; })) emitSelect();
    } else if (d.kind === "resize") {
      var n = d.next;
      if (n && (n.w !== d.it.w || n.h !== d.it.h) && items.some(function (x) { return x.id === n.id; })) {
        commitItems(items.map(function (x) { return x.id === n.id ? n : x; }));
      } else render();
    } else render();
  }
  function updateCursor(s) {
    var c = "";
    if (tool === "select" && !locked) {
      var h = handleAt(s);
      if (h) c = h.corner === "nw" || h.corner === "se" ? "nwse-resize" : "nesw-resize";
      else {
        var hit = hitItem(toCanvas(s));
        if (hit && selected.has(hit.id)) c = "move";
      }
    }
    if (c !== selectCursor) { selectCursor = c; setPanCursor(); }
  }
  function nudge(dx, dy) {
    if (!selected.size || locked) return;
    commitItems(moved(dx, dy));
  }
  function deleteSelection() {
    if (!selected.size || locked) return;
    var gone = new Set(selected);
    selected = new Set();
    commitItems(items.filter(function (it) { return !gone.has(it.id); }));
    emitSelect();
  }
  // Outline around each selected item, handles and the size label for a
  // single screenshot, and the selection box; drawn in screen px.
  function paintSelection() {
    var list = (drag && drag.preview) || items;
    var shot = soleShot(list);
    if (selLabel) {
      if (shot) {
        var tl = toScreen(shot.x, shot.y);
        selLabel.textContent = "Screenshot · " + Math.round(shot.nw) + " × " + Math.round(shot.nh);
        selLabel.style.left = Math.round(tl[0]) + "px";
        selLabel.style.top = Math.round(tl[1] - 24) + "px";
        selLabel.hidden = false;
      } else selLabel.hidden = true;
    }
    var boxing = drag && drag.kind === "box" && drag.cur !== drag.start;
    if (!selected.size && !boxing) return;
    var accent = css.select;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = accent;
    list.forEach(function (it) {
      if (!selected.has(it.id)) return;
      var b = cachedBounds(it), m = it.t === "shot" ? 0 : STROKE / 2 * view.z + 4;
      var a = toScreen(b.x, b.y);
      ctx.strokeRect(a[0] - m, a[1] - m, b.w * view.z + 2 * m, b.h * view.z + 2 * m);
    });
    if (shot) {
      var c = corners(shot);
      ctx.fillStyle = css.handle;
      for (var k in c) {
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(c[k][0] - HANDLE / 2, c[k][1] - HANDLE / 2, HANDLE, HANDLE, 2);
        else ctx.rect(c[k][0] - HANDLE / 2, c[k][1] - HANDLE / 2, HANDLE, HANDLE);
        ctx.fill();
        ctx.stroke();
      }
    }
    if (boxing) {
      var a0 = toScreen(drag.start[0], drag.start[1]), a1 = toScreen(drag.cur[0], drag.cur[1]);
      var x = Math.min(a0[0], a1[0]), y = Math.min(a0[1], a1[1]), w = Math.abs(a1[0] - a0[0]), h = Math.abs(a1[1] - a0[1]);
      ctx.fillStyle = withAlpha(accent, 0.08);
      ctx.fillRect(x, y, w, h);
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    }
    ctx.restore();
  }

  // Two-finger scroll pans; ⌘ + scroll and pinch (wheel with ctrlKey) zoom around the pointer.
  board.addEventListener("wheel", function (e) {
    e.preventDefault();
    var unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H || 800 : 1;
    var dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.ctrlKey || e.metaKey) {
      var s = screenPoint(e);
      zoomAt(view.z * Math.exp(-clamp(dy, -30, 30) * 0.01), s[0], s[1]);
    } else {
      panBy(dx, dy);
    }
  }, { passive: false });
  // WebKit (the app's web view) reports trackpad pinch as gesture events, not ctrl+wheel.
  var gesture = null;
  board.addEventListener("gesturestart", function (e) {
    e.preventDefault();
    gesture = { z: view.z };
  });
  board.addEventListener("gesturechange", function (e) {
    e.preventDefault();
    if (!gesture || !num(e.scale)) return;
    var s = num(e.clientX) ? screenPoint(e) : [W / 2, H / 2];
    zoomAt(gesture.z * e.scale, s[0], s[1]);
  });
  board.addEventListener("gestureend", function (e) { e.preventDefault(); gesture = null; });

  // ---------- Text ----------
  var textAt = null; // canvas point (left, middle of the line)
  function openText(p) {
    textAt = p;
    textEdit.value = "";
    textEdit.hidden = false;
    textEdit.style.color = css[colour];
    placeText();
    textEdit.focus();
  }
  function placeText() {
    if (!textAt || textEdit.hidden) return;
    var z = view.z;
    textEdit.style.left = (textAt[0] - view.x) * z + "px";
    textEdit.style.top = (textAt[1] - TEXT_LINE / 2 - view.y) * z + "px";
    textEdit.style.fontSize = TEXT_SIZE * z + "px";
    textEdit.style.lineHeight = textEdit.style.height = TEXT_LINE * z + "px";
    sizeText();
  }
  function sizeText() { textEdit.style.width = Math.max(24, textWidth(textEdit.value || "") * view.z + 12) + "px"; }
  function finishText() {
    if (textEdit.hidden) return;
    var s = textEdit.value.replace(/\s+$/, "");
    var at = textAt;
    textEdit.hidden = true;
    textAt = null;
    if (s && at) commitItems(items.concat([{ id: newId(), t: "text", c: colour, x: at[0], y: r1(at[1] - TEXT_LINE / 2), s: s }]));
  }
  function cancelText() { textEdit.hidden = true; textAt = null; }
  textEdit.addEventListener("input", sizeText);
  textEdit.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); finishText(); }
    else if (e.key === "Escape") { e.preventDefault(); cancelText(); }
  });
  textEdit.addEventListener("blur", finishText);

  // ---------- Screenshots ----------
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }
  function isImage(f) { return f && /^image\/(png|jpeg|gif|webp)$/.test(f.type); }
  // Adds a new screenshot every time: centred in the view, about 60% of the
  // view's height (narrower if it's wide, never above its natural size), moved
  // over while it would sit exactly on another one. The original stays in `shots`.
  // `at` (optional, canvas units) places it instead: {cx, cy} centres it there,
  // {x, y} puts its top-left corner there. Resolves to the new item's id, or null.
  function addPicture(file, at) {
    if (locked || !isImage(file)) return Promise.resolve(null);
    return readFile(file).then(function (src) {
      if (typeof src !== "string" || !SRC_RE.test(src)) throw new Error("That picture couldn't be read");
      return new Promise(function (resolve, reject) {
        var id = newId();
        var entry = loadShot(id, src, function (img) { resolve({ id: id, img: img }); },
          function () { reject(new Error("That picture couldn't be read")); });
        if (ready(entry)) resolve({ id: id, img: entry.img });
      });
    }).then(function (r) {
      if (locked) return null;
      var nw = r.img.naturalWidth, nh = r.img.naturalHeight;
      var vw = (W || 800) / view.z, vh = (H || 600) / view.z;
      var h = Math.min(vh * 0.6, nh, (vw * 0.8 * nh) / nw);
      var w = (h * nw) / nh;
      var x = r1(view.x + vw / 2 - w / 2), y = r1(view.y + vh / 2 - h / 2);
      if (at && num(at.cx) && num(at.cy)) { x = r1(at.cx - w / 2); y = r1(at.cy - h / 2); }
      else if (at && num(at.x) && num(at.y)) { x = r1(at.x); y = r1(at.y); }
      var taken = items.filter(function (it) { return it.t === "shot"; });
      for (var n = 0; n < 500 && taken.some(function (s) { return Math.abs(s.x - x) < 0.5 && Math.abs(s.y - y) < 0.5; }); n++) {
        x = r1(x + NUDGE); y = r1(y + NUDGE);
      }
      commitItems(items.concat([{ id: r.id, t: "shot", x: x, y: y, w: r1(w), h: r1(h), nw: nw, nh: nh }]));
      return r.id;
    }).catch(function (e) { setStatus(e.message || String(e)); return null; });
  }
  // Several files land one after another, so each is nudged off the last.
  // With `at` ({cx, cy} in canvas units) the first is centred there and the
  // rest start on its corner, so they're nudged off it.
  function addPictures(files, at) {
    var place = at || null;
    return files.reduce(function (p, f) {
      return p.then(function () {
        return addPicture(f, place).then(function (id) {
          if (at && id) {
            var it = items.filter(function (x) { return x.id === id; })[0];
            if (it) place = { x: it.x, y: it.y };
          }
          return id;
        });
      });
    }, Promise.resolve(null));
  }
  function imagesFrom(list) {
    var out = [];
    for (var i = 0; list && i < list.length; i++) {
      var f = list[i].getAsFile ? (list[i].kind === "file" ? list[i].getAsFile() : null) : list[i];
      if (isImage(f)) out.push(f);
    }
    return out;
  }
  document.addEventListener("paste", function (e) {
    var fs = imagesFrom(e.clipboardData && e.clipboardData.items);
    if (!fs.length) return;
    e.preventDefault();
    addPictures(fs);
  });
  board.addEventListener("dragover", function (e) { e.preventDefault(); if (!locked) board.classList.add("drop"); });
  board.addEventListener("dragleave", function () { board.classList.remove("drop"); });
  board.addEventListener("drop", function (e) {
    e.preventDefault();
    board.classList.remove("drop");
    addPictures(imagesFrom(e.dataTransfer && e.dataTransfer.files));
  });
  // In Araniko the webview swallows HTML5 file drops, so the app hands them
  // over as `drag` / `drop` events instead (x, y in this screen's CSS pixels).
  function fileFromBase64(f) {
    try {
      var bin = atob(f.data), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], String(f.name || "picture"), { type: f.type });
    } catch (e) { return null; }
  }
  if (window.araniko && typeof window.araniko.on === "function") {
    window.araniko.on("drag", function (d) { board.classList.toggle("drop", !!(d && d.over) && !locked); });
    window.araniko.on("drop", function (d) {
      board.classList.remove("drop");
      if (!d) return;
      var files = [];
      (Array.isArray(d.files) ? d.files : []).forEach(function (f) {
        if (!f || typeof f.data !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(f.type)) return;
        var file = fileFromBase64(f);
        if (file) files.push(file);
      });
      var skipped = num(d.skipped) && d.skipped > 0 ? Math.round(d.skipped) : 0;
      if (skipped) {
        setStatus(skipped === 1
          ? "1 file wasn't added: Sumi takes PNG, JPEG, GIF or WebP up to 20 MB"
          : skipped + " files weren't added: Sumi takes PNG, JPEG, GIF or WebP up to 20 MB");
      }
      if (!files.length || locked) return;
      var at = null;
      if (num(d.x) && num(d.y)) { var c = toCanvas([d.x, d.y]); at = { cx: c[0], cy: c[1] }; }
      addPictures(files, at);
    });
  }
  fileInput.addEventListener("change", function () {
    addPictures(imagesFrom(fileInput.files));
    fileInput.value = "";
  });
  // A screenshot's image supplied later (e.g. from storage). Resolves true once
  // drawn; a src that won't load drops that screenshot and resolves false.
  function setShot(id, src) {
    if (typeof id !== "string" || typeof src !== "string" || !SRC_RE.test(src)) return Promise.resolve(false);
    return new Promise(function (resolve) {
      var entry = loadShot(id, src, function () { resolve(true); }, function () { resolve(false); });
      if (ready(entry)) { render(); resolve(true); }
    });
  }
  function getShot(id) {
    var e = shots.get(id);
    return e ? e.src : null;
  }

  // ---------- Export ----------
  // One PNG of every item, cropped to their bounds plus 24px, on the board
  // colour, ≤ 2400px long side; JPEG 0.85 if the PNG is over 5 MB. Resolves to
  // {name, data} (base64, no prefix), or null when empty. Waits for screenshots to load.
  // With `ids` (an array), only those items: cropped to their bounds.
  function exportImage(ids) {
    if (isEmpty()) return Promise.resolve(null);
    var only = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    var list = only ? items.filter(function (it) { return only.has(it.id); }) : items;
    if (!list.length) return Promise.resolve(null);
    var waits = list.filter(function (it) { return it.t === "shot"; }).map(function (it) {
      var e = shots.get(it.id);
      return e && !ready(e) ? e.img.decode().catch(function () {}) : null;
    });
    return Promise.all(waits).then(function () { return drawExport(only); });
  }
  function drawExport(only) {
    readCss();
    var b = itemsBounds(only);
    var x0 = b.x - PAD, y0 = b.y - PAD;
    var w = b.w + 2 * PAD, h = b.h + 2 * PAD;
    var detail = 2;
    items.forEach(function (it) {
      if (only && !only.has(it.id)) return;
      var e = it.t === "shot" && shots.get(it.id);
      if (ready(e)) detail = Math.max(detail, e.img.naturalWidth / it.w);
    });
    var s = Math.min(detail, MAX_SIDE / Math.max(w, h));
    var c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    var cx = c.getContext("2d");
    cx.fillStyle = css.board;
    cx.fillRect(0, 0, c.width, c.height);
    cx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    var saved = live, savedErased = erased;
    live = null; erased = null;
    paint(cx, { rect: null, px: s, glow: 2 * s, full: true, only: only });
    live = saved; erased = savedErased;
    var data = c.toDataURL("image/png").split(",")[1];
    if (data.length * 0.75 > MAX_PNG) return { name: "sketch.jpg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] };
    return { name: "sketch.png", data: data };
  }

  // ---------- UI ----------
  function setTool(t) {
    if (!textEdit.hidden) finishText();
    tool = t;
    board.setAttribute("data-tool", t);
    if (t !== "select") { drag = null; setSelection([]); selectCursor = ""; setPanCursor(); }
    document.querySelectorAll("[data-tool]").forEach(function (b) {
      if (b === board) return;
      var on = b.getAttribute("data-tool") === t;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  function swatchColour(b) { return b.getAttribute("data-colour"); }
  function setColour(c) {
    if (c === "white") c = "green";
    if (COLOURS.indexOf(c) < 0) return;
    colour = c;
    document.querySelectorAll("[data-colour]").forEach(function (b) {
      var on = swatchColour(b) === c;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.setAttribute("role", "radio");
    });
    if (!textEdit.hidden) textEdit.style.color = css[c];
  }
  function refreshUi() {
    emptyEl.hidden = !isEmpty() || !!live || !textEdit.hidden;
    document.querySelectorAll('[data-act="undo"]').forEach(function (b) { b.disabled = locked || !undoStack.length; });
    document.querySelectorAll('[data-act="redo"]').forEach(function (b) { b.disabled = locked || !redoStack.length; });
    document.querySelectorAll('[data-act="clear"]').forEach(function (b) { b.disabled = locked || isEmpty(); });
    document.querySelectorAll("[data-tool], [data-colour], [data-act=picture]").forEach(function (b) { if (b !== board) b.disabled = locked; });
    sendBtn.disabled = locked || blocked || isEmpty();
    var pb = document.getElementById("pickBtn");
    if (pb) {
      pb.disabled = locked;
      if (locked && pb.getAttribute("aria-expanded") === "true") { $("#pickMenu").hidden = true; pb.setAttribute("aria-expanded", "false"); }
    }
    board.classList.toggle("locked", locked);
    refreshZoomUi();
  }
  // Zoom buttons, when the page has them: data-act="zoom-in" | "zoom-out" | "fit", and [data-zoom] shows the level.
  function refreshZoomUi() {
    document.querySelectorAll('[data-act="zoom-in"]').forEach(function (b) { b.disabled = !canZoomIn(); });
    document.querySelectorAll('[data-act="zoom-out"]').forEach(function (b) { b.disabled = !canZoomOut(); });
    var pct = Math.round(view.z * 100) + "%";
    document.querySelectorAll("[data-zoom]").forEach(function (el) { el.textContent = pct; });
    document.querySelectorAll('[data-act="fit"]').forEach(function (b) { b.title = "Fit everything (" + pct + ")"; });
  }
  function setStatus(text) { statusEl.textContent = text || ""; }
  function setLocked(v) {
    locked = !!v;
    if (locked) { cancelText(); live = null; erased = null; drag = null; selectCursor = ""; setPanCursor(); }
    note.readOnly = locked;
    refreshUi();
    render();
  }

  document.addEventListener("click", function (e) {
    var b = e.target.closest("button");
    if (!b || b.disabled) return;
    var act = b.getAttribute("data-act");
    if (b.hasAttribute("data-tool") && b !== board) setTool(b.getAttribute("data-tool"));
    else if (b.hasAttribute("data-colour")) setColour(swatchColour(b));
    else if (act === "undo") undo();
    else if (act === "redo") redo();
    else if (act === "clear") clearAll();
    else if (act === "picture") fileInput.click();
    else if (act === "zoom-in") zoomIn();
    else if (act === "zoom-out") zoomOut();
    else if (act === "fit") fit();
  });
  sendBtn.addEventListener("click", function () {
    if (sendBtn.disabled) return;
    if (typeof api.onSend === "function") api.onSend({ note: note.value, state: getState() });
    else exportImage().then(function (out) { console.log("[Sumi] Send is wired in phase 2", out && out.name); });
  });
  note.addEventListener("input", function () {
    showCleared(false);
    if (blocked) { blocked = false; refreshUi(); }
    emitChange();
  });

  function typing() {
    var a = document.activeElement;
    return a === note || a === textEdit || (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable));
  }
  // A button reached with the keyboard keeps Space for itself.
  function keyboardButton() {
    var a = document.activeElement;
    try { return !!a && a.tagName === "BUTTON" && a.matches(":focus-visible"); } catch (_) { return false; }
  }
  window.addEventListener("keydown", function (e) {
    var mod = e.metaKey || e.ctrlKey;
    // ⌘+ / ⌘− zoom in steps around the middle of the view.
    if (mod && !e.altKey && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomIn(); return; }
    if (mod && !e.altKey && (e.key === "-" || e.key === "_")) { e.preventDefault(); zoomOut(); return; }
    // ⌘Z / ⇧⌘Z inside the screen; the note and the text box keep their own undo.
    if (mod && !e.altKey && e.code === "KeyZ") {
      if (typing()) return;
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    // Select: V picks the tool; arrows nudge, Delete/Backspace and ⌘⌫ remove the
    // selection (⌘⌫ with nothing selected clears everything), Escape drops it.
    var a = document.activeElement;
    if (a !== textEdit && a !== note && !locked) {
      if (e.key === "Backspace" && mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        if (selected.size) deleteSelection(); else clearAll();
        return;
      }
      if (!mod && !e.altKey && !typing()) {
        var step = e.shiftKey ? 10 : 1;
        var arrows = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
        if ((e.key === "v" || e.key === "V") && !e.shiftKey) { e.preventDefault(); setTool("select"); return; }
        if (selected.size && arrows[e.key] && !drag) { e.preventDefault(); nudge(arrows[e.key][0], arrows[e.key][1]); return; }
        if (selected.size && (e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); deleteSelection(); return; }
        if (selected.size && e.key === "Escape") { e.preventDefault(); setSelection([]); return; }
      }
    }
    // Space held: drag pans.
    if (e.code === "Space" && !mod && !typing() && !keyboardButton()) {
      e.preventDefault();
      if (!spaceDown) { spaceDown = true; setPanCursor(); }
    }
  });
  window.addEventListener("keyup", function (e) {
    if (e.code === "Space" && spaceDown) { spaceDown = false; setPanCursor(); }
  });
  window.addEventListener("blur", function () { spaceDown = false; setPanCursor(); });

  // Theme or Appearance changes from araniko.js: re-read the colours and redraw.
  new MutationObserver(function () { readCss(); setColour(colour); render(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
  new ResizeObserver(resize).observe(board);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { bounds = new WeakMap(); render(); });

  // ---------- Layout from the context ----------
  var context = null;
  function applyContext(c) {
    context = c || {};
    var sheet = context.place === "project-topbar-button";
    body.setAttribute("data-layout", sheet ? "sheet" : "sidebar");
    note.placeholder = "What should Nayo do?";
    var name = context.project && context.project.name;
    $("#for").textContent = name ? "for " + name : "";
    // The project changed in place (send.js): ask for the list again so the picker names the new one.
    var id = context.project && context.project.id;
    if (projects && id && id !== projects.current) loadProjects();
    renderPicker();
    if (!locked) setIdleLabel(); // not while "Sending…" shows
    resize();
  }
  // The send button names the project once there is one; "Send to Nayo" only before the context arrives.
  // On the page the picker next to it names the project, so it reads just "Send".
  // While anything is selected it reads "Send selection" (only the selected items go).
  function idleLabel() {
    if (selected.size) return "Send selection";
    if (pickerShown()) return "Send";
    var name = context && context.project && context.project.name;
    return name ? "Send to " + name : "Send to Nayo";
  }

  // ---------- Project picker (sidebar page only) ----------
  // plugin.yaml gives the page `picker: screen`: Araniko drops its top-bar Project menu and
  // Sumi draws it here, left of Send. The side sheet and a plain browser keep "Send to <project>".
  var pickEl = $("#pick"), pickBtn = $("#pickBtn"), pickLabel = $("#pickLabel"), pickMenu = $("#pickMenu");
  var projects = null; // {current, projects: [{id, name, nayo}]} once araniko.projects.list() answers
  function projectsApi() {
    var P = window.araniko && window.araniko.projects;
    return P && typeof P.list === "function" && typeof P.pick === "function" ? P : null;
  }
  function loadProjects() {
    var P = projectsApi();
    if (!P) return;
    P.list().then(function (r) {
      if (!r || !Array.isArray(r.projects) || !r.projects.length) return;
      projects = { current: r.current, projects: r.projects.filter(function (p) { return p && p.id; }) };
      renderPicker();
      if (!locked) setIdleLabel();
    }, function (e) { console.warn("[Sumi] projects not listed:", (e && e.message) || e); });
  }
  function pickerShown() { return !!(projects && context && context.place === "sidebar-page"); }
  function currentName() {
    var cur = projects && projects.projects.filter(function (p) { return p.id === projects.current; })[0];
    return (cur && cur.name) || (context && context.project && context.project.name) || "";
  }
  function iconSvg(name) {
    var p = window.SUMI_ICONS && window.SUMI_ICONS[name];
    return p ? '<svg class="i" viewBox="0 0 24 24" fill="none" aria-hidden="true">' + p + "</svg>" : "";
  }
  function renderPicker() {
    var on = pickerShown();
    pickEl.hidden = !on;
    if (!on) { closePicker(false); return; }
    var name = currentName();
    pickLabel.textContent = "Project: " + name;
    pickBtn.title = "Project: " + name;
  }
  function menuItems() { return Array.prototype.slice.call(pickMenu.querySelectorAll(".pick-item")); }
  function buildMenu() {
    pickMenu.textContent = "";
    projects.projects.forEach(function (p) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "pick-item";
      b.setAttribute("role", "menuitemradio");
      var cur = p.id === projects.current;
      b.setAttribute("aria-checked", cur ? "true" : "false");
      b.tabIndex = -1;
      var check = document.createElement("span");
      check.className = "pick-check";
      if (cur) check.innerHTML = iconSvg("tick");
      var label = document.createElement("span");
      label.className = "pick-name";
      label.textContent = p.name || p.id;
      b.appendChild(check);
      b.appendChild(label);
      if (p.nayo) {
        var d = document.createElement("span");
        d.className = "pick-detail";
        d.textContent = "Nayo running";
        b.appendChild(d);
      }
      b.addEventListener("click", function () { pickProject(p.id); });
      pickMenu.appendChild(b);
    });
    var sep = document.createElement("div");
    sep.className = "pick-sep";
    sep.setAttribute("role", "separator");
    pickMenu.appendChild(sep);
    var m = document.createElement("button");
    m.type = "button";
    m.className = "pick-item pick-manage";
    m.setAttribute("role", "menuitem");
    m.tabIndex = -1;
    m.textContent = "Turn Sumi on in more projects…";
    m.addEventListener("click", manageProjects);
    pickMenu.appendChild(m);
  }
  function pickerOpen() { return !pickMenu.hidden; }
  function openPicker(focusLast) {
    if (!pickerShown() || locked || pickerOpen()) return;
    buildMenu();
    pickMenu.hidden = false;
    pickBtn.setAttribute("aria-expanded", "true");
    var list = menuItems();
    var cur = pickMenu.querySelector('[aria-checked="true"]');
    (focusLast ? list[list.length - 1] : cur || list[0]).focus();
  }
  function closePicker(refocus) {
    if (!pickerOpen()) return;
    pickMenu.hidden = true;
    pickBtn.setAttribute("aria-expanded", "false");
    if (refocus) pickBtn.focus();
  }
  function pickProject(id) {
    closePicker(true);
    if (!projectsApi() || !projects || id === projects.current) return;
    // Araniko reloads the page on that project; send.js saves this draft on pagehide.
    window.araniko.projects.pick(id).catch(function (e) { console.warn("[Sumi] project not picked:", (e && e.message) || e); });
  }
  function manageProjects() {
    closePicker(true);
    var P = window.araniko && window.araniko.projects;
    if (P && typeof P.manage === "function") {
      window.araniko.projects.manage().catch(function (e) { console.warn("[Sumi] can't open Plugins:", (e && e.message) || e); });
    }
  }
  pickBtn.addEventListener("click", function () { if (pickerOpen()) closePicker(true); else openPicker(false); });
  pickBtn.addEventListener("keydown", function (e) {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); openPicker(e.key === "ArrowUp"); }
  });
  pickMenu.addEventListener("keydown", function (e) {
    e.stopPropagation(); // the canvas's own keys (arrows nudge, Escape drops the selection) stay out
    var list = menuItems();
    var i = list.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); list[(i + 1) % list.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
    else if (e.key === "Home") { e.preventDefault(); list[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); list[list.length - 1].focus(); }
    else if (e.key === "Escape") { e.preventDefault(); closePicker(true); }
    else if (e.key === "Tab") { closePicker(false); }
  });
  document.addEventListener("pointerdown", function (e) {
    if (pickerOpen() && !pickEl.contains(e.target)) closePicker(false);
  }, true);
  window.addEventListener("blur", function () { closePicker(false); });
  function setIdleLabel() {
    var l = sendBtn.querySelector(".send-label");
    l.textContent = idleLabel();
    sendBtn.title = l.textContent;
  }
  function boot() {
    readCss();
    setTool(tool);
    setColour("green");
    paintDots();
    refreshUi();
    if (window.araniko && typeof window.araniko.context === "function") {
      applyContext({ place: "sidebar-page" });
      window.araniko.context().then(function (c) { applyContext(c); loadProjects(); }, function () {});
    } else {
      // Opened in a plain browser: a fake context so it's testable (?layout=sheet for the side sheet).
      var sheet = /[?&]layout=sheet\b/.test(location.search);
      applyContext({ project: { id: "p_demo", name: "Araniko" }, place: sheet ? "project-topbar-button" : "sidebar-page", fake: true });
    }
  }

  function subscribe(list, fn) {
    list.push(fn);
    return function () { var i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); };
  }
  var api = {
    // Model
    getState: getState,
    setState: setState,
    getShot: getShot,
    setShot: setShot,
    onChange: function (fn) { return subscribe(listeners, fn); },
    isEmpty: isEmpty,
    undo: undo,
    redo: redo,
    clear: clearAll,
    addPicture: addPicture,
    exportImage: exportImage,
    // Hooks for the select tool
    hitItem: function (p, slop) { var it = hitItem(p, slop); return it ? JSON.parse(JSON.stringify(it)) : null; },
    boundsOf: boundsOf,
    // Selection (Select tool): ids in drawing order
    select: function (ids) {
      var have = byId(items);
      setSelection((Array.isArray(ids) ? ids : []).filter(function (id) { return have.has(id); }));
    },
    selection: selectedIds,
    selectedIds: selectedIds,
    onSelect: function (fn) { return subscribe(selListeners, fn); },
    // View
    getView: getView,
    setView: setView,
    onView: function (fn) { return subscribe(viewListeners, fn); },
    zoomIn: zoomIn,
    zoomOut: zoomOut,
    canZoomIn: canZoomIn,
    canZoomOut: canZoomOut,
    fit: fit,
    zoomLevel: function () { return view.z; },
    viewScale: function () { return view.z; },
    // Note, status, lock and labels
    getNote: function () { return note.value; },
    setNote: function (v) { note.value = v || ""; },
    setStatus: setStatus,
    setLocked: setLocked,
    setSendLabel: function (t) { sendBtn.querySelector(".send-label").textContent = t; sendBtn.title = t; },
    // Back to "Send to <project>" (just "Send" when the picker names the project).
    setIdleLabel: setIdleLabel,
    // Send stays off until the canvas or the note changes.
    blockSend: function () { blocked = true; refreshUi(); },
    // Clears the canvas, the note, the view and the history (New sketch).
    reset: function () { note.value = ""; setState({ v: 2, items: [] }); },
    context: function () { return context; },
    setContext: applyContext,
    onSend: null,
  };
  window.Sumi = api;
  boot();
})();
