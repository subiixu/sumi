// Scratch: a small drawing board for sending sketches to Nayo.
// Marks are plain JSON in board coordinates (CSS px from the board's centre),
// so the board can be saved as a draft and redrawn at any frame size.
// window.Scratch exposes getState/setState/onChange/exportImage for phase 2.
(function () {
  "use strict";

  var STROKE = 3;
  var TEXT_SIZE = 18;
  var TEXT_LINE = 24;
  var PAD = 24;
  var MAX_SIDE = 2400;
  var MAX_PNG = 5 * 1024 * 1024;
  var COLOURS = ["white", "blue", "orange", "red"];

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

  // ---------- Icons ----------
  document.querySelectorAll("[data-icon]").forEach(function (el) {
    var p = window.SCRATCH_ICONS && window.SCRATCH_ICONS[el.getAttribute("data-icon")];
    if (p) el.insertAdjacentHTML("afterbegin", '<svg class="i" viewBox="0 0 24 24" fill="none" aria-hidden="true">' + p + "</svg>");
  });

  // ---------- Model ----------
  var marks = [];
  var picture = null; // {src, x, y, w, h}
  var undoStack = [];
  var redoStack = [];
  var listeners = [];
  var tool = "pen";
  var colour = "white";
  var live = null; // the mark being drawn
  var locked = false;
  var W = 0, H = 0, dpr = 1;
  // View scale: 1 unless a loaded sketch is bigger than the board, then it's drawn smaller to fit.
  // Stored coordinates never change; pointer input maps back through 1/k.
  var k = 1;
  var blocked = false; // Send off until the next change (after the hourly limit)
  var images = new Map(); // src -> HTMLImageElement
  var erased = null; // indexes the eraser has touched during a drag

  function snapshot() { return { marks: marks, picture: picture }; }
  function commit(next) {
    undoStack.push(snapshot());
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
    marks = next.marks;
    picture = next.picture;
    changed();
  }
  function undo() {
    if (!undoStack.length || locked) return;
    redoStack.push(snapshot());
    var s = undoStack.pop();
    marks = s.marks; picture = s.picture;
    changed();
  }
  function redo() {
    if (!redoStack.length || locked) return;
    undoStack.push(snapshot());
    var s = redoStack.pop();
    marks = s.marks; picture = s.picture;
    changed();
  }
  function clearAll() {
    if (locked || (!marks.length && !picture)) return;
    commit({ marks: [], picture: null });
  }
  function isEmpty() { return !marks.length && !picture; }
  function changed() {
    blocked = false;
    if (isEmpty()) k = 1;
    refreshUi();
    render();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](getState()); } catch (e) { console.error(e); }
    }
  }
  function getState() {
    return JSON.parse(JSON.stringify({ v: 1, marks: marks, picture: picture }));
  }
  function setState(json) {
    var s = typeof json === "string" ? JSON.parse(json) : json || {};
    marks = Array.isArray(s.marks) ? s.marks.filter(validMark) : [];
    picture = validPicture(s.picture) ? s.picture : null;
    if (picture) imageFor(picture.src);
    undoStack = []; redoStack = [];
    cancelText();
    fitView();
    changed();
  }
  function num(n) { return typeof n === "number" && isFinite(n); }
  function pt(p) { return Array.isArray(p) && num(p[0]) && num(p[1]); }
  function validMark(m) {
    if (!m || COLOURS.indexOf(m.c) < 0) return false;
    switch (m.t) {
      case "pen": return Array.isArray(m.pts) && m.pts.length > 0 && m.pts.every(pt);
      case "line": case "arrow": return pt(m.a) && pt(m.b);
      case "box": case "circle": return num(m.x) && num(m.y) && num(m.w) && num(m.h);
      case "text": return num(m.x) && num(m.y) && typeof m.s === "string" && m.s.length > 0;
    }
    return false;
  }
  function validPicture(p) {
    return p && typeof p.src === "string" && /^data:image\/(png|jpeg);base64,/.test(p.src) && num(p.x) && num(p.y) && num(p.w) && num(p.h);
  }
  function r1(n) { return Math.round(n * 10) / 10; }

  // ---------- Colours & fonts ----------
  var css = {};
  function readCss() {
    var cs = getComputedStyle(document.documentElement);
    COLOURS.forEach(function (c) { css[c] = cs.getPropertyValue("--sc-" + c).trim() || "#ecedef"; });
    css.board = cs.getPropertyValue("--sc-board").trim() || "#121417";
    css.mono = cs.getPropertyValue("--sc-mono").trim() || "ui-monospace, Menlo, monospace";
  }
  function font() { return TEXT_SIZE + "px " + css.mono; }

  // ---------- Drawing ----------
  function drawMark(c, m) {
    c.strokeStyle = c.fillStyle = css[m.c];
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
  function imageFor(src) {
    var img = images.get(src);
    if (!img) {
      img = new Image();
      img.onload = render;
      img.src = src;
      images.set(src, img);
    }
    return img;
  }
  function paint(c) {
    if (picture) {
      var img = imageFor(picture.src);
      if (img.complete && img.naturalWidth) c.drawImage(img, picture.x, picture.y, picture.w, picture.h);
    }
    // While erasing, marks the drag has touched are already gone from view.
    for (var i = 0; i < marks.length; i++) if (!(erased && erased.has(i))) drawMark(c, marks[i]);
    if (live && live.t !== "eraser") drawMark(c, live);
  }
  var queued = false;
  function render() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr * k, 0, 0, dpr * k, (dpr * W) / 2, (dpr * H) / 2);
      paint(ctx);
    });
  }
  function resize() {
    var r = board.getBoundingClientRect();
    W = r.width; H = r.height; dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    fitView();
    render();
  }
  // Scale the view so everything stored fits the board (never above 1).
  function fitView() {
    if (!W || !H) return;
    var ext = [0, 0];
    function grow(b) {
      ext[0] = Math.max(ext[0], Math.abs(b.x), Math.abs(b.x + b.w));
      ext[1] = Math.max(ext[1], Math.abs(b.y), Math.abs(b.y + b.h));
    }
    if (picture) grow(picture);
    for (var i = 0; i < marks.length; i++) grow(norm(boundsOf(marks[i])));
    var m = STROKE + 8;
    k = Math.min(1, ext[0] ? (W / 2 - m) / ext[0] : 1, ext[1] ? (H / 2 - m) / ext[1] : 1);
    if (!(k > 0.05)) k = 0.05;
    textEdit.style.fontSize = TEXT_SIZE * k + "px";
    textEdit.style.lineHeight = textEdit.style.height = TEXT_LINE * k + "px";
  }

  // ---------- Bounds & hit testing ----------
  function textWidth(s) { ctx.save(); ctx.font = font(); var w = ctx.measureText(s).width; ctx.restore(); return w; }
  function boundsOf(m) {
    var xs, ys;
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
  function hits(m, p, r) {
    if (m.t === "pen") return minDistPath(p, m.pts) <= r;
    if (m.t === "line" || m.t === "arrow") return distSeg(p, m.a, m.b) <= r;
    if (m.t === "text") {
      var b = boundsOf(m);
      return p[0] >= b.x - r && p[0] <= b.x + b.w + r && p[1] >= b.y - r && p[1] <= b.y + b.h + r;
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

  // ---------- Pointer input ----------
  function boardPoint(e) {
    var r = board.getBoundingClientRect();
    return [r1((e.clientX - r.left - W / 2) / k), r1((e.clientY - r.top - H / 2) / k)];
  }
  function shapeFrom(start, p, shift) {
    var w = p[0] - start[0], h = p[1] - start[1];
    if (shift) {
      var s = Math.max(Math.abs(w), Math.abs(h));
      w = (w < 0 ? -1 : 1) * s; h = (h < 0 ? -1 : 1) * s;
    }
    return { x: start[0], y: start[1], w: r1(w), h: r1(h) };
  }
  var start = null;

  canvas.addEventListener("pointerdown", function (e) {
    if (locked || e.button !== 0) return;
    var p = boardPoint(e);
    if (tool === "text") {
      e.preventDefault();
      if (!textEdit.hidden) { finishText(); return; }
      openText(p);
      return;
    }
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    start = p;
    if (tool === "pen") live = { t: "pen", c: colour, pts: [p] };
    else if (tool === "line" || tool === "arrow") live = { t: tool, c: colour, a: p, b: p };
    else if (tool === "box" || tool === "circle") live = Object.assign({ t: tool, c: colour }, shapeFrom(p, p, false));
    else if (tool === "eraser") { live = { t: "eraser" }; erased = new Set(); eraseAt(p); }
    refreshUi();
    render();
  });
  canvas.addEventListener("pointermove", function (e) {
    if (!live) return;
    var p = boardPoint(e);
    if (live.t === "pen") {
      var last = live.pts[live.pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 2) live.pts.push(p);
    } else if (live.t === "line" || live.t === "arrow") live.b = p;
    else if (live.t === "box" || live.t === "circle") Object.assign(live, shapeFrom(start, p, e.shiftKey));
    else if (live.t === "eraser") eraseAt(p);
    render();
  });
  function endStroke() {
    if (!live) return;
    var m = live;
    live = null;
    if (m.t === "eraser") {
      var gone = erased;
      erased = null;
      if (gone.size) commit({ marks: marks.filter(function (_, i) { return !gone.has(i); }), picture: picture });
      else render();
      return;
    }
    var keep = true;
    if (m.t === "line" || m.t === "arrow") keep = Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) > 3;
    else if (m.t === "box" || m.t === "circle") keep = Math.abs(m.w) > 3 || Math.abs(m.h) > 3;
    if (keep) commit({ marks: marks.concat([m]), picture: picture });
    else { refreshUi(); render(); }
  }
  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);
  canvas.addEventListener("lostpointercapture", endStroke);

  // The eraser marks things to remove while dragging and fades them; one Undo step on release.
  function eraseAt(p) {
    for (var i = 0; i < marks.length; i++) if (!erased.has(i) && hits(marks[i], p, 8 / k)) erased.add(i);
  }

  // ---------- Text ----------
  var textAt = null;
  function openText(p) {
    textAt = p;
    textEdit.value = "";
    textEdit.hidden = false;
    textEdit.style.color = css[colour];
    textEdit.style.left = p[0] * k + W / 2 + "px";
    textEdit.style.top = (p[1] - TEXT_LINE / 2) * k + H / 2 + "px";
    sizeText();
    textEdit.focus();
  }
  function sizeText() { textEdit.style.width = Math.max(24, textWidth(textEdit.value || "") * k + 12) + "px"; }
  function finishText() {
    if (textEdit.hidden) return;
    var s = textEdit.value.replace(/\s+$/, "");
    var at = textAt;
    textEdit.hidden = true;
    textAt = null;
    if (s && at) commit({ marks: marks.concat([{ t: "text", c: colour, x: at[0], y: r1(at[1] - TEXT_LINE / 2), s: s }]), picture: picture });
  }
  function cancelText() { textEdit.hidden = true; textAt = null; }
  textEdit.addEventListener("input", sizeText);
  textEdit.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); finishText(); }
    else if (e.key === "Escape") { e.preventDefault(); cancelText(); }
  });
  textEdit.addEventListener("blur", finishText);

  // ---------- Pictures ----------
  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("That picture couldn't be read")); };
      img.src = src;
    });
  }
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }
  // Big pastes are scaled down on load so the board stays fast (long side ≤ 2400px).
  function addPicture(file) {
    if (locked || !file || !/^image\/(png|jpeg)$/.test(file.type)) return Promise.resolve();
    return readFile(file).then(loadImage).then(function (img) {
      var nw = img.naturalWidth, nh = img.naturalHeight;
      var src = img.src;
      var k = Math.min(1, MAX_SIDE / Math.max(nw, nh));
      if (k < 1) {
        var c = document.createElement("canvas");
        c.width = Math.round(nw * k); c.height = Math.round(nh * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        src = file.type === "image/jpeg" ? c.toDataURL("image/jpeg", 0.9) : c.toDataURL("image/png");
        nw = c.width; nh = c.height;
      }
      // Centred and scaled to fit inside the board with a margin.
      var fit = Math.min(1, (W / k - 64) / nw, (H / k - 64) / nh);
      var w = r1(nw * fit), h = r1(nh * fit);
      if (src === img.src) images.set(src, img); else imageFor(src);
      commit({ marks: marks, picture: { src: src, x: r1(-w / 2), y: r1(-h / 2), w: w, h: h } });
    }).catch(function (e) { setStatus(e.message || String(e)); });
  }
  function imageFrom(list) {
    for (var i = 0; list && i < list.length; i++) {
      var f = list[i].getAsFile ? (list[i].kind === "file" ? list[i].getAsFile() : null) : list[i];
      if (f && /^image\/(png|jpeg)$/.test(f.type)) return f;
    }
    return null;
  }
  document.addEventListener("paste", function (e) {
    var f = imageFrom(e.clipboardData && e.clipboardData.items);
    if (!f) return;
    e.preventDefault();
    addPicture(f);
  });
  board.addEventListener("dragover", function (e) { e.preventDefault(); if (!locked) board.classList.add("drop"); });
  board.addEventListener("dragleave", function () { board.classList.remove("drop"); });
  board.addEventListener("drop", function (e) {
    e.preventDefault();
    board.classList.remove("drop");
    addPicture(imageFrom(e.dataTransfer && e.dataTransfer.files));
  });
  fileInput.addEventListener("change", function () {
    addPicture(fileInput.files && fileInput.files[0]);
    fileInput.value = "";
  });

  // ---------- Export ----------
  // One PNG cropped to what's drawn plus 24px, on the board colour, ≤ 2400px
  // long side; JPEG 0.85 if the PNG is over 5 MB. Resolves to {name, data}
  // (base64, no prefix), or null when the board is empty. Waits for the picture to load.
  function exportImage() {
    if (isEmpty()) return Promise.resolve(null);
    var img = picture && imageFor(picture.src);
    var ready = img && !(img.complete && img.naturalWidth) ? img.decode() : Promise.resolve();
    return ready.then(drawExport);
  }
  function drawExport() {
    readCss();
    var bs = marks.map(boundsOf);
    if (picture) bs.push(picture);
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    bs.forEach(function (b) {
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    });
    var half = STROKE / 2;
    x0 -= PAD + half; y0 -= PAD + half; x1 += PAD + half; y1 += PAD + half;
    var w = x1 - x0, h = y1 - y0;
    var detail = 2;
    if (picture) { var img = imageFor(picture.src); if (img.naturalWidth) detail = Math.max(detail, img.naturalWidth / picture.w); }
    var s = Math.min(detail, MAX_SIDE / Math.max(w, h));
    var c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    var cx = c.getContext("2d");
    cx.fillStyle = css.board;
    cx.fillRect(0, 0, c.width, c.height);
    cx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    var saved = live; live = null;
    paint(cx);
    live = saved;
    var data = c.toDataURL("image/png").split(",")[1];
    if (data.length * 0.75 > MAX_PNG) return { name: "sketch.jpg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] };
    return { name: "sketch.png", data: data };
  }

  // ---------- UI ----------
  function setTool(t) {
    if (!textEdit.hidden) finishText();
    tool = t;
    board.setAttribute("data-tool", t);
    document.querySelectorAll("[data-tool]").forEach(function (b) {
      if (b === board) return;
      var on = b.getAttribute("data-tool") === t;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  function setColour(c) {
    colour = c;
    document.querySelectorAll("[data-colour]").forEach(function (b) {
      var on = b.getAttribute("data-colour") === c;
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
    board.classList.toggle("locked", locked);
  }
  function setStatus(text) { statusEl.textContent = text || ""; }
  function setLocked(v) {
    locked = !!v;
    if (locked) { cancelText(); live = null; }
    note.readOnly = locked;
    refreshUi();
    render();
  }

  document.addEventListener("click", function (e) {
    var b = e.target.closest("button");
    if (!b || b.disabled) return;
    if (b.hasAttribute("data-tool") && b !== board) setTool(b.getAttribute("data-tool"));
    else if (b.hasAttribute("data-colour")) setColour(b.getAttribute("data-colour"));
    else if (b.getAttribute("data-act") === "undo") undo();
    else if (b.getAttribute("data-act") === "redo") redo();
    else if (b.getAttribute("data-act") === "clear") clearAll();
    else if (b.getAttribute("data-act") === "picture") fileInput.click();
  });
  sendBtn.addEventListener("click", function () {
    if (sendBtn.disabled) return;
    if (typeof api.onSend === "function") api.onSend({ note: note.value, state: getState() });
    else exportImage().then(function (out) { console.log("[Scratch] Send is wired in phase 2", out && out.name); });
  });
  note.addEventListener("input", function () {
    if (blocked) { blocked = false; refreshUi(); }
    for (var i = 0; i < listeners.length; i++) try { listeners[i](getState()); } catch (e) { console.error(e); }
  });

  // ⌘Z / ⇧⌘Z inside the screen; the note and the text box keep their own undo.
  window.addEventListener("keydown", function (e) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.code !== "KeyZ") return;
    var a = document.activeElement;
    if (a === note || a === textEdit) return;
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
  });

  // Theme or Appearance changes from araniko.js: re-read the colours and redraw.
  new MutationObserver(function () { readCss(); setColour(colour); render(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
  new ResizeObserver(resize).observe(board);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(render);

  // ---------- Layout from the context ----------
  var context = null;
  function applyContext(c) {
    context = c || {};
    var sheet = context.place === "project-topbar-button";
    body.setAttribute("data-layout", sheet ? "sheet" : "sidebar");
    note.rows = sheet ? 2 : 1;
    note.placeholder = sheet ? "" : "Note for Nayo";
    var name = context.project && context.project.name;
    $("#for").textContent = name ? "for " + name : "";
    if (!locked) setIdleLabel(); // not while "Sending…" shows
    resize();
  }
  // The send button names the project once there is one; "Send to Nayo" only before the context arrives.
  function idleLabel() {
    var name = context && context.project && context.project.name;
    return name ? "Send to " + name : "Send to Nayo";
  }
  function setIdleLabel() {
    var l = sendBtn.querySelector(".send-label");
    l.textContent = idleLabel();
    sendBtn.title = l.textContent;
  }
  function boot() {
    readCss();
    setTool("pen");
    setColour("white");
    refreshUi();
    if (window.araniko && typeof window.araniko.context === "function") {
      applyContext({ place: "sidebar-page" });
      window.araniko.context().then(applyContext, function () {});
    } else {
      // Opened in a plain browser: a fake context so it's testable (?layout=sheet for the side sheet).
      var sheet = /[?&]layout=sheet\b/.test(location.search);
      applyContext({ project: { id: "p_demo", name: "Araniko" }, place: sheet ? "project-topbar-button" : "sidebar-page", fake: true });
    }
  }

  var api = {
    getState: getState,
    setState: setState,
    onChange: function (fn) {
      listeners.push(fn);
      return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
    },
    exportImage: exportImage,
    isEmpty: isEmpty,
    getNote: function () { return note.value; },
    setNote: function (v) { note.value = v || ""; },
    setStatus: setStatus,
    setLocked: setLocked,
    setSendLabel: function (t) { sendBtn.querySelector(".send-label").textContent = t; sendBtn.title = t; },
    // Back to "Send to <project>".
    setIdleLabel: setIdleLabel,
    // Send stays off until the board or the note changes.
    blockSend: function () { blocked = true; refreshUi(); },
    // Clears the board, the note and the history (New sketch).
    reset: function () { note.value = ""; setState({ v: 1, marks: [], picture: null }); },
    viewScale: function () { return k; },
    undo: undo,
    redo: redo,
    clear: clearAll,
    addPicture: addPicture,
    context: function () { return context; },
    setContext: applyContext,
    onSend: null,
  };
  window.Scratch = api;
  boot();
})();
