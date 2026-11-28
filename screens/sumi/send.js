// Sumi, phase 2: sending the sketch to Nayo, the send states, and a per-project draft.
// Uses window.Sumi (sumi.js) and window.araniko (araniko.js, given by Araniko).
(function () {
  "use strict";

  var S = window.Sumi;
  var A = window.araniko || null;
  var DRAFT_SIDE = 1600;
  var TITLE_MAX = 60;

  var body = document.body;
  var statusEl = document.getElementById("status");
  var iconEl = document.getElementById("resultIcon");
  var newBtn = document.getElementById("newSketch");
  var keepEl = document.getElementById("keep");
  var note = document.getElementById("note");

  function projectName() {
    var c = S.context() || {};
    return (c.project && c.project.name) || "this project";
  }
  function icon(name) {
    var p = window.SUMI_ICONS && window.SUMI_ICONS[name];
    return p ? '<svg class="i" viewBox="0 0 24 24" fill="none">' + p + "</svg>" : "";
  }

  // ---------- Send states ----------
  var result = null;
  function setResult(kind, text) {
    result = kind;
    if (kind) body.setAttribute("data-result", kind); else body.removeAttribute("data-result");
    iconEl.innerHTML = kind === "sent" ? icon("done") : kind === "waiting" ? icon("waiting") : "";
    S.setStatus(text || "");
    statusEl.title = text || "";
    newBtn.hidden = kind !== "sent" && kind !== "waiting";
  }
  // In the sidebar the message sits where the note was; clicking it brings the note back.
  statusEl.addEventListener("click", function () {
    if (!result || body.getAttribute("data-layout") !== "sidebar") return;
    setResult(null);
    note.focus();
  });
  newBtn.addEventListener("click", function () {
    setResult(null);
    S.reset(); // clears board, note and history; the change below deletes the draft
  });

  function hourly(msg) {
    var m = /(\d+)\s*min/i.exec(msg);
    var when = m ? "in " + m[1] + " min" : "later";
    return "10 sent to " + projectName() + " this hour. Try again " + when + ".";
  }
  function titleFrom(text) {
    var first = (text.split("\n")[0] || "").trim();
    return first ? first.slice(0, TITLE_MAX).trim() : "Sketch";
  }

  // ---------- What goes with a send ----------
  // Picture 1 is the whole canvas (S.exportImage). Then up to 3 screenshots at full size: the
  // ones with the most marks over them, then the newest. They're attached in canvas order and
  // numbered as on the canvas (1 = first added), so the text and the pictures line up.
  // With a selection ("Send selection"), only the selected items go: picture 1 is cropped to
  // them and the screenshots are picked from the selected ones, still numbered as on the canvas.
  var FULL_SHOTS = 3; // the app takes 4 pictures at most
  var PICTURE_MAX = 5 * 1024 * 1024; // decoded bytes per picture (the app's limit)
  var IMAGE_URL = /^data:image\/(png|jpeg);base64,/i;

  function meets(a, b) {
    return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
  }
  // `only` (a Set of ids, optional): use just those items; numbers stay the whole canvas's.
  function pickShots(items, only) {
    var shots = [], marks = [], n = 0;
    items.forEach(function (it, i) {
      if (it.t === "shot") n++;
      if (only && !only.has(it.id)) return;
      if (it.t === "shot") shots.push({ id: it.id, i: i, n: n, rect: { x: it.x, y: it.y, w: it.w, h: it.h } });
      else marks.push(S.boundsOf(it));
    });
    shots.forEach(function (sh) {
      sh.hits = marks.filter(function (b) { return b && meets(b, sh.rect); }).length;
    });
    var ranked = shots.slice().sort(function (a, b) { return b.hits - a.hits || b.i - a.i; });
    return { count: shots.length, ranked: ranked };
  }
  function decoded(data) {
    return (data.length * 3) / 4 - (/==$/.test(data) ? 2 : /=$/.test(data) ? 1 : 0);
  }
  function loadImage(src) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }
  // The screenshot as {name, data}, at most 5 MB decoded: as it is when it's a PNG or JPEG that
  // fits, otherwise JPEG 0.9 on the board colour, smaller each time until it fits. null: no image.
  function fullPicture(src, n) {
    var m = IMAGE_URL.exec(src || "");
    if (m) {
      var data = src.slice(m[0].length);
      if (decoded(data) <= PICTURE_MAX) return Promise.resolve({ name: "screenshot-" + n + (m[1].toLowerCase() === "png" ? ".png" : ".jpg"), data: data });
    }
    if (!src) return Promise.resolve(null);
    return loadImage(src).then(function (img) {
      if (!img || !img.naturalWidth) return null;
      var k = 1;
      for (var tries = 0; tries < 8; tries++) {
        var c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * k));
        c.height = Math.max(1, Math.round(img.naturalHeight * k));
        var g = c.getContext("2d");
        g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--sc-board").trim() || "#121417";
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        var out = c.toDataURL("image/jpeg", 0.9).split(",")[1] || "";
        var size = decoded(out);
        if (out && size <= PICTURE_MAX) return { name: "screenshot-" + n + ".jpg", data: out };
        k *= Math.min(0.9, Math.sqrt(PICTURE_MAX / size) * 0.95);
      }
      return null;
    });
  }
  // The original when it's in memory, otherwise the saved copy.
  function shotSource(id) {
    var src = S.getShot(id) || written.get(id) || prepared.get(id);
    if (src) return Promise.resolve(src);
    if (!store) return Promise.resolve(null);
    return store.get(PIC + id).then(function (r) {
      var v = r && typeof r === "object" ? r.value : r;
      return typeof v === "string" ? v : null;
    }, function () { return null; });
  }
  function fullShots(picked) {
    var out = [], i = 0;
    function next() {
      if (out.length >= FULL_SHOTS || i >= picked.length) return Promise.resolve(out);
      var sh = picked[i++];
      return shotSource(sh.id).then(function (src) { return fullPicture(src, sh.n); }).then(function (p) {
        if (p) out.push({ n: sh.n, pic: p });
        return next();
      }, next);
    }
    return next().then(function () {
      return out.sort(function (a, b) { return a.n - b.n; });
    });
  }
  function listOf(ns) {
    if (ns.length < 2) return String(ns[0]);
    return ns.slice(0, -1).join(", ") + " and " + ns[ns.length - 1];
  }
  // `part`: a selected part was sent, not the whole canvas; `all` = its screenshots' numbers.
  function sketchLine(count, ns, part, all) {
    var t = part
      ? "A selected part of the sketch is attached as a picture (not the whole canvas)."
      : "The sketch is attached as a picture (the whole canvas).";
    if (count) {
      t += part
        ? " It has " + (count === 1 ? "screenshot " : "screenshots ") + listOf(all)
        : " It has " + count + (count === 1 ? " screenshot" : " screenshots");
      if (!ns.length) t += ".";
      else {
        var which = ns.length === count
          ? (count === 1 ? "it's" : count === 2 ? "both are" : "all " + count + " are")
          : (ns.length === 1 ? "screenshot " + ns[0] + " is" : "screenshots " + listOf(ns) + " are");
        t += "; " + which + " also attached at full size, so small text can be read.";
      }
    }
    return t + " It was drawn in Sumi.";
  }

  var sending = false;
  S.onSend = function (o) {
    if (sending) return;
    if (!A || typeof A.sendBrief !== "function") {
      setResult("error", "Open Sumi in Araniko to send it.");
      return;
    }
    sending = true;
    setResult(null);
    S.setLocked(true);
    S.setSendLabel("Sending…");
    var text = (o.note || "").trim();
    var ids = typeof S.selectedIds === "function" ? S.selectedIds() : [];
    var part = ids.length > 0;
    var pick = pickShots(S.getState().items, part ? new Set(ids) : null);
    Promise.all([S.exportImage(part ? ids : undefined), fullShots(pick.ranked)]).then(function (r) {
      var pic = r[0], shots = r[1];
      if (!pic) throw new Error("Draw something first.");
      var all = pick.ranked.map(function (s) { return s.n; }).sort(function (a, b) { return a - b; });
      var line = sketchLine(pick.count, shots.map(function (s) { return s.n; }), part, all);
      return A.sendBrief({
        title: titleFrom(text),
        brief: text ? text + "\n\n" + line : line,
        pictures: [pic].concat(shots.map(function (s) { return s.pic; })),
      });
    }).then(function (r) {
      done();
      if (r && r.waiting) setResult("waiting", "Saved for " + projectName() + ". Nayo gets it when it starts.");
      else setResult("sent", "Sent to " + projectName() + "'s Nayo. It's in the Inbox.");
    }, function (e) {
      done();
      var msg = (e && e.message) || String(e);
      if (/this hour/i.test(msg)) {
        setResult("limit", hourly(msg));
        S.blockSend();
      } else {
        setResult("error", msg);
      }
    });
  };
  function done() {
    sending = false;
    S.setLocked(false);
    S.setIdleLabel();
  }


  // ---------- Drafts, per project (araniko.storage) ----------
  // "draft"    = {v:2, items, note, views:{page?, sheet?}}: no image data.
  // "pic:<id>" = that screenshot as a JPEG data URL, ≤1600px long side, on the board colour.
  // Saved as soon as a change is finished, the note 300 ms after typing, the view 500 ms after
  // it settles, and everything at once when the page is left. Every write on leave is a posted
  // message fired in the same call, so the app can still carry it out after the screen closes.
  var store = A && A.storage && typeof A.storage.get === "function" ? A.storage : null;
  var PIC = "pic:";
  var VALUE_MAX = 1040000; // the store takes up to 1 MiB per value (as written-out JSON); keep a little room
  var TOTAL_MAX = 5 * 1024 * 1024 - 32768; // 5 MiB per plugin and project, keys included
  var NOTE_AFTER = 300;
  var VIEW_AFTER = 500;
  var RESTORED_FOR = 3000;

  var savedEl = document.getElementById("saved");
  var restoredEl = document.getElementById("restored");

  var loaded = !store; // no saving until this project's draft has been read
  var applying = false;
  var gen = 0; // bumped on project switch; async work from an older project is dropped
  var projectId = null;
  var win = "page"; // "page" (sidebar page) or "sheet" (anything else): one saved view each
  var noteTimer = 0, viewTimer = 0, restoredTimer = 0;
  var otherViews = {}; // views as stored, so this window's save keeps the other window's
  var lastItems = null; // items JSON as of the last save
  var lastNote = null;
  var lastDraft = null; // draft JSON as last written
  var prepared = new Map(); // shot id -> its saved copy (JPEG data URL), ready ahead of any save
  var preparing = new Set();
  var written = new Map(); // shot id -> the data URL stored under pic:<id>
  var stored = new Set(); // ids with a pic:<id> key in storage (from storage.list, then tracked)
  var shown = 0; // change counter; "Saved" shows only for the latest change

  function show(el, on) { if (el) el.hidden = !on; }
  function bytes(s) {
    // UTF-8 length; data URLs and ids are ASCII, so this only costs anything for the note.
    var n = s.length;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); if (c > 0x7f) n += c > 0x7ff ? 2 : 1; }
    return n;
  }
  function shotsOf(items) { return items.filter(function (it) { return it.t === "shot"; }); }

  S.onChange(function () {
    if (applying) return;
    if (result && !sending) setResult(null);
    shown++;
    show(savedEl, false);
    var state = S.getState();
    prepareShots(state.items);
    if (!store || !loaded) return;
    var itemsJson = JSON.stringify(state.items);
    if (itemsJson !== lastItems) {
      clearTimeout(noteTimer); noteTimer = 0;
      save({ state: state, user: true });
    } else if (S.getNote() !== lastNote) {
      clearTimeout(noteTimer);
      noteTimer = setTimeout(function () { noteTimer = 0; save({ user: true }); }, NOTE_AFTER);
    }
  });
  if (typeof S.onView === "function") {
    S.onView(function () {
      if (!store || !loaded || applying) return;
      clearTimeout(viewTimer);
      viewTimer = setTimeout(function () { viewTimer = 0; save({}); }, VIEW_AFTER);
    });
  }

  // Leaving: write everything now, without waiting on anything.
  function leave() {
    clearTimeout(noteTimer); noteTimer = 0;
    clearTimeout(viewTimer); viewTimer = 0;
    if (store && loaded) save({ leave: true });
  }
  window.addEventListener("pagehide", leave);
  window.addEventListener("beforeunload", leave);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") leave(); else watchProject();
  });
  window.addEventListener("focus", watchProject);

  // A JPEG of at most 1600px on the long side, on the board colour (JPEG has no transparency).
  function shrink(src) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        try {
          // 1600px at 0.85 first; a busy screenshot that's still over the 1 MB value limit
          // steps down in quality, then in size, so it's still kept.
          var bg = getComputedStyle(document.documentElement).getPropertyValue("--sc-board").trim() || "#121417";
          var side = DRAFT_SIDE, q = 0.85, out = null;
          for (var i = 0; i < 6; i++) {
            var k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
            var c = document.createElement("canvas");
            c.width = Math.max(1, Math.round(img.naturalWidth * k));
            c.height = Math.max(1, Math.round(img.naturalHeight * k));
            var g = c.getContext("2d");
            g.fillStyle = bg;
            g.fillRect(0, 0, c.width, c.height);
            g.drawImage(img, 0, 0, c.width, c.height);
            out = c.toDataURL("image/jpeg", q);
            if (out.length + 2 <= VALUE_MAX) break;
            if (q > 0.65) q = 0.65; else side = Math.round(side * 0.75);
          }
          resolve(out);
        } catch (e) { resolve(null); }
      };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }

  // Each new screenshot gets its saved copy made straight away, so no save waits on an image.
  function prepareShots(items) {
    shotsOf(items).forEach(function (it) {
      var id = it.id;
      if (prepared.has(id) || preparing.has(id)) return;
      var src = S.getShot(id);
      if (!src) return; // its image is still coming from storage
      preparing.add(id);
      var g = gen;
      shrink(src).then(function (out) {
        if (g !== gen) return;
        preparing.delete(id);
        // If it won't shrink, the original is the copy when it fits in one value.
        prepared.set(id, out || (src.length + 2 <= VALUE_MAX ? src : ""));
        if (store && loaded) save({}); // writes pic:<id> now, if it fits
      });
    });
  }

  function warn(e) { console.warn("[Sumi] draft not saved:", (e && e.message) || e); }
  function setPic(id, src) {
    written.set(id, src);
    stored.add(id);
    store.set(PIC + id, src).catch(function (e) {
      if (written.get(id) === src) written.delete(id); // try again on the next save
      warn(e);
    });
  }
  function deletePic(id) {
    written.delete(id);
    stored.delete(id);
    store.delete(PIC + id).catch(function () {});
  }

  // Everything is fired synchronously: deletes first (to make room), then the draft, then the
  // screenshots newest first. o.leave: a shot whose copy isn't ready goes as its original when
  // that fits in one value. o.user: show "Saved" when the draft lands.
  function save(o) {
    o = o || {};
    if (!store || !loaded) return;
    var state = o.state || S.getState();
    var text = S.getNote();
    var itemsJson = JSON.stringify(state.items);
    lastItems = itemsJson;
    lastNote = text;

    if (!state.items.length && !text.trim()) {
      // Nothing left (New sketch, or Clear with no note): the saved sketch goes, views included.
      show(keepEl, false);
      otherViews = {};
      stored.forEach(deletePic);
      if (lastDraft !== "") {
        lastDraft = "";
        store.delete("draft").catch(function () {});
      }
      return;
    }

    var views = {};
    Object.keys(otherViews).forEach(function (k) { views[k] = otherViews[k]; });
    views[win] = S.getView ? S.getView() : state.view;
    otherViews = views;
    var draft = { v: 2, items: state.items, note: text, views: views };
    var draftJson = JSON.stringify(draft);
    var total = bytes("draft") + bytes(draftJson);

    // Screenshots newest first (later in the list = added later); once one doesn't fit, the
    // older ones aren't kept either.
    var shots = shotsOf(state.items);
    var ids = new Set(shots.map(function (it) { return it.id; }));
    var keep = [], decided = new Set(), dropped = 0, full = false;
    for (var i = shots.length - 1; i >= 0; i--) {
      var id = shots[i].id;
      var src = prepared.get(id);
      if (src === undefined && o.leave) {
        var orig = S.getShot(id);
        src = orig && orig.length + 2 <= VALUE_MAX ? orig : "";
      }
      if (src === undefined) {
        // Not ready yet: written when its copy is. Until then whatever is stored stays.
        if (written.has(id)) total += PIC.length + id.length + written.get(id).length + 2;
        continue;
      }
      decided.add(id);
      var size = PIC.length + id.length + src.length + 2;
      if (!src || src.length + 2 > VALUE_MAX) { dropped++; continue; }
      if (full || total + size > TOTAL_MAX) { full = true; dropped++; continue; }
      total += size;
      keep.push([id, src]);
    }
    var keepIds = new Set(keep.map(function (k) { return k[0]; }));

    stored.forEach(function (id) {
      if (!ids.has(id) || (decided.has(id) && !keepIds.has(id))) deletePic(id);
    });
    if (draftJson !== lastDraft) {
      lastDraft = draftJson;
      var mine = shown;
      store.set("draft", draft).then(function () {
        if (o.user && mine === shown) show(savedEl, true);
      }, function (e) {
        if (lastDraft === draftJson) lastDraft = null;
        warn(e);
      });
    }
    keep.forEach(function (k) { if (written.get(k[0]) !== k[1]) setPic(k[0], k[1]); });

    if (dropped) {
      keepEl.textContent = shots.length + " screenshots. " + (dropped === 1
        ? "The oldest one isn't kept if you leave; send now or remove one."
        : "The oldest " + dropped + " aren't kept if you leave; send now or remove " + dropped + ".");
    }
    show(keepEl, dropped > 0);
  }

  function value(r) {
    // get() answers {value}; take a bare value too.
    return r && typeof r === "object" && !Array.isArray(r) && "value" in r && Object.keys(r).length === 1 ? r.value : r;
  }
  function validView(v) {
    return v && typeof v === "object" && isFinite(v.x) && isFinite(v.y) && isFinite(v.z) && v.z > 0;
  }

  function load() {
    if (!store) return;
    loaded = false;
    var g = gen;
    var listed = typeof store.list === "function"
      ? store.list().then(function (r) { return r; }, function () { return null; })
      : Promise.resolve(null);
    Promise.all([store.get("draft"), listed]).then(function (rs) {
      if (g !== gen) return null;
      var d = value(rs[0]);
      var l = rs[1];
      var keys = (l && Array.isArray(l.keys) && l.keys) || (Array.isArray(l) ? l : []);
      keys.forEach(function (k) { if (typeof k === "string" && k.indexOf(PIC) === 0) stored.add(k.slice(PIC.length)); });
      // Don't overwrite anything drawn while the draft was loading.
      if (!d || typeof d !== "object" || !S.isEmpty() || S.getNote()) return null;
      var legacy = !!d.state;
      applying = true;
      try {
        if (legacy) {
          S.setState(d.state); // 0.2: {marks, picture}; the engine converts it
        } else if (Array.isArray(d.items)) {
          otherViews = d.views && typeof d.views === "object" ? d.views : {};
          Object.keys(otherViews).forEach(function (k) { if (!validView(otherViews[k])) delete otherViews[k]; });
          var st = { v: 2, items: d.items };
          if (otherViews[win]) st.view = otherViews[win];
          S.setState(st);
        }
        S.setNote(typeof d.note === "string" ? d.note : "");
      } finally { applying = false; }
      var state = S.getState();
      if (state.items.length || S.getNote()) {
        show(restoredEl, true);
        clearTimeout(restoredTimer);
        restoredTimer = setTimeout(function () { show(restoredEl, false); }, RESTORED_FOR);
      }
      if (legacy) { lastDraft = null; return null; } // its picture is in the state; saved as v2 below
      lastDraft = JSON.stringify({ v: 2, items: state.items, note: S.getNote(), views: otherViews });
      // Each screenshot's saved copy; one that's missing or won't load is dropped by the engine.
      return Promise.all(shotsOf(state.items).map(function (it) {
        return store.get(PIC + it.id).then(value, function () { return null; }).then(function (src) {
          if (g !== gen) return;
          var ok = typeof src === "string" && /^data:image\/(png|jpeg);base64,/.test(src);
          if (ok) { prepared.set(it.id, src); written.set(it.id, src); stored.add(it.id); }
          return S.setShot(it.id, ok ? src : "data:image/png;base64,AA==");
        });
      }));
    }, function (e) { console.warn("[Sumi] draft not loaded:", (e && e.message) || e); })
      .then(function () {
        if (g !== gen) return;
        loaded = true;
        var state = S.getState();
        prepareShots(state.items);
        save({ state: state }); // a 0.2 draft becomes v2; anything drawn while loading is kept
      });
  }

  function placeOf(c) { return c && c.place === "sidebar-page" ? "page" : "sheet"; }

  // The app reloads the screen when the sidebar picker switches project. If the context ever
  // changes in place instead, save the current project first, then load the next one's draft.
  function watchProject() {
    if (!A || typeof A.context !== "function") return;
    A.context().then(function (c) {
      var id = c && c.project && c.project.id;
      if (!id || id === projectId) return;
      if (projectId === null) { projectId = id; return; }
      leave(); // fired now, while the old project's state is still here
      projectId = id;
      win = placeOf(c);
      gen++;
      setResult(null);
      show(keepEl, false);
      show(savedEl, false);
      show(restoredEl, false);
      prepared.clear(); preparing.clear(); written.clear(); stored.clear();
      otherViews = {}; lastItems = null; lastNote = null; lastDraft = null;
      S.setContext(c);
      applying = true;
      try { S.reset(); } finally { applying = false; }
      load();
    }, function () {});
  }

  // Start: learn the window type and project, then read the draft.
  if (A && typeof A.context === "function") {
    A.context().then(function (c) {
      win = placeOf(c);
      if (c && c.project && c.project.id && projectId === null) projectId = c.project.id;
    }, function () {}).then(load);
  } else {
    load();
  }
})();
