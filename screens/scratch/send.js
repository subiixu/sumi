// Scratch, phase 2: sending the sketch to Nayo, the send states, and a per-project draft.
// Uses window.Scratch (scratch.js) and window.araniko (araniko.js, given by Araniko).
(function () {
  "use strict";

  var S = window.Scratch;
  var A = window.araniko || null;
  var SAVE_AFTER = 1000;
  var DRAFT_MAX = 990000; // the store takes up to 1 MB per value; keep a little room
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
    var p = window.SCRATCH_ICONS && window.SCRATCH_ICONS[name];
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

  var sending = false;
  S.onSend = function (o) {
    if (sending) return;
    if (!A || typeof A.sendBrief !== "function") {
      setResult("error", "Open Scratch in Araniko to send it.");
      return;
    }
    sending = true;
    setResult(null);
    S.setLocked(true);
    S.setSendLabel("Sending…");
    var text = (o.note || "").trim();
    S.exportImage().then(function (pic) {
      if (!pic) throw new Error("Draw something first.");
      var line = "The sketch is attached as a picture. It was drawn in Scratch.";
      return A.sendBrief({
        title: titleFrom(text),
        brief: text ? text + "\n\n" + line : line,
        pictures: [pic],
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

  // ---------- Drafts: araniko.storage key "draft" = {state, note}, per project ----------
  var store = A && A.storage && typeof A.storage.get === "function" ? A.storage : null;
  var loaded = !store; // no saving until this project's draft has been read
  var applying = false;
  var timer = 0;
  var projectId = null;
  var shrunk = { src: null, out: null }; // last picture shrunk for the draft

  S.onChange(function () {
    if (applying) return;
    if (result && !sending) setResult(null);
    if (!S.getState().picture) keepEl.hidden = true;
    schedule();
  });
  function schedule() {
    if (!store || !loaded) return;
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_AFTER);
  }
  function flush() {
    if (!timer) return;
    clearTimeout(timer);
    save();
  }

  // A JPEG of at most 1600px on the long side, on the board colour (JPEG has no transparency).
  function shrink(src) {
    if (shrunk.src === src) return Promise.resolve(shrunk.out);
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var k = Math.min(1, DRAFT_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.naturalWidth * k));
        c.height = Math.max(1, Math.round(img.naturalHeight * k));
        var g = c.getContext("2d");
        g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--sc-board").trim() || "#121417";
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        var out = c.toDataURL("image/jpeg", 0.85);
        shrunk = { src: src, out: out };
        resolve(out);
      };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }

  function save() {
    timer = 0;
    if (!store) return;
    var state = S.getState();
    var text = S.getNote();
    if (!state.marks.length && !state.picture && !text.trim()) {
      keepEl.hidden = true;
      store.delete("draft").catch(function () {});
      return;
    }
    var pic = state.picture ? shrink(state.picture.src) : Promise.resolve(null);
    pic.then(function (src) {
      var kept = true;
      if (state.picture) {
        if (src) state.picture.src = src;
        if (!src || JSON.stringify({ state: state, note: text }).length > DRAFT_MAX) {
          state.picture = null;
          kept = false;
        }
      }
      keepEl.hidden = kept;
      return store.set("draft", { state: state, note: text });
    }).catch(function (e) { console.warn("[Scratch] draft not saved:", e && e.message); });
  }

  function load() {
    if (!store) return;
    loaded = false;
    store.get("draft").then(function (d) {
      // Don't overwrite anything drawn while the draft was loading.
      if (d && typeof d === "object" && S.isEmpty() && !S.getNote()) {
        applying = true;
        try {
          if (d.state) S.setState(d.state);
          S.setNote(typeof d.note === "string" ? d.note : "");
        } finally { applying = false; }
      }
    }, function () {}).then(function () { loaded = true; });
  }

  // The app reloads the screen when the sidebar picker switches project. If the context ever
  // changes in place instead, drop what's pending (it can't reach the old project any more)
  // and load the new project's draft.
  function watchProject() {
    if (!A || typeof A.context !== "function") return;
    A.context().then(function (c) {
      var id = c && c.project && c.project.id;
      if (!id) return;
      if (projectId === null) { projectId = id; return; }
      if (id === projectId) return;
      projectId = id;
      clearTimeout(timer); timer = 0;
      setResult(null);
      keepEl.hidden = true;
      S.setContext(c);
      applying = true;
      try { S.reset(); } finally { applying = false; }
      load();
    }, function () {});
  }
  window.addEventListener("focus", watchProject);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flush(); else watchProject();
  });
  window.addEventListener("pagehide", flush);

  watchProject();
  load();
})();
