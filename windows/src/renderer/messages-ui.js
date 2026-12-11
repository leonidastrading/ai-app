"use strict";
// UAI Messages — the chat panel embedded on the main screen, above the prompt.
// This file is identical in the web app and the Windows app; each provides a
// small backend (window.UAIMsgBackend) that talks to Firestore its own way:
//   start(ui)                 -> calls ui.setMe(me), ui.setConversations(list)
//   lookup(email)             -> Promise<{uid,email,name,photo}|null>
//   open(other)               -> Promise; then calls ui.setThread(convId, items)
//   close()
//   send(convId, text, att)   -> Promise<boolean>     att = {name,type,data}|null
//   notify(title, body)
//   markRead(convId, atMs)    -> records that I've read up to atMs (read receipts)
//   openExternal(url)         -> opens a link in the default browser
// A conversation is { id, other, lastText, lastAt, lastFrom, otherRead(ms) }.
// A message is { id, from, text, at(ms), att? }. Attachments travel inline as a
// data URL (no Storage needed), so they are kept small: images are downscaled,
// other files are limited to MAX_FILE bytes.

(function () {
  var backend = window.UAIMsgBackend;
  if (!backend) return;

  var MAX_DATA = 700000;   // max data-URL length stored in one message
  var MAX_FILE = 500000;   // max size of a non-image file
  var EMOJI = "😀 😂 🤣 😊 😍 😘 😎 🤔 😅 😢 😭 😡 👍 👎 🙏 👏 🙌 💪 🔥 ✨ 🎉 ❤️ 💔 💯 ✅ ❌ 👀 🤝 🚀 💰 📈 📉 ☕ 🍕 🍺 🎂 🌞 🌙 ⭐ 😴".split(" ");

  var me = null, convs = {}, openId = null, openOther = null;
  var seen = {}, notified = {}, firstLoad = true, pending = null, root = null;
  var items = [], sentRead = {};
  try { seen = JSON.parse(localStorage.getItem("uai.msg.seen") || "{}") || {}; } catch (e) {}

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); }
  function nm(o) { return (o && (o.name || o.email)) || "Someone"; }
  function q(sel) { return root ? root.querySelector(sel) : null; }
  function saveSeen() { try { localStorage.setItem("uai.msg.seen", JSON.stringify(seen)); } catch (e) {} }
  function convIdFor(a, b) { return [a, b].sort().join("__"); }
  function isUnread(c) { return c.lastFrom && c.lastFrom !== me.uid && (c.lastAt || 0) > (seen[c.id] || 0); }
  function watching() { return !!openId && document.hasFocus() && root && root.offsetParent !== null; }

  function timeOf(ms) { return ms ? new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""; }
  function dayOf(ms) {
    var d = new Date(ms), now = new Date(), y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === now.toDateString()) return "Today";
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
  }

  // Escape, then turn URLs into links (opened in the default browser).
  function rich(text) {
    return esc(text).replace(/\b((?:https?:\/\/|www\.)[^\s<]+[^\s<.,;:!?)\]'"])/gi, function (u) {
      var href = /^www\./i.test(u) ? "https://" + u : u;
      return '<a class="msgx-link" href="' + href + '">' + u + "</a>";
    });
  }

  // ---- mount ----
  function mount() {
    if (root) return;
    var anchor = document.getElementById("ask-form") || document.getElementById("universal-form");
    if (!anchor) return;
    root = document.createElement("section");
    root.id = "msg-embed";
    root.className = "msgx";
    root.innerHTML =
      '<div class="msgx-head"><strong>Messages</strong><span class="msgx-count" hidden></span>' +
      '<div class="msgx-people"></div>' +
      '<form class="msgx-add"><input type="email" placeholder="Add by Gmail…" autocomplete="off"><button type="submit" title="Add">+</button></form></div>' +
      '<p class="msgx-err"></p>' +
      '<div class="msgx-body" hidden>' +
      '  <div class="msgx-title"><span class="msgx-who"></span><button type="button" class="msgx-x" title="Close conversation">×</button></div>' +
      '  <div class="msgx-thread"></div>' +
      '  <div class="msgx-pending" hidden></div>' +
      '  <div class="msgx-emoji" hidden></div>' +
      '  <form class="msgx-compose">' +
      '    <button type="button" class="msgx-attach" title="Attach a photo or file">📎</button>' +
      '    <button type="button" class="msgx-emoji-btn" title="Emoji">😊</button>' +
      '    <textarea rows="1" placeholder="Message"></textarea>' +
      '    <button type="submit" class="msgx-send" title="Send">↑</button>' +
      "  </form>" +
      "</div>" +
      '<input type="file" class="msgx-file" hidden>';
    anchor.parentNode.insertBefore(root, anchor);

    q(".msgx-add").addEventListener("submit", function (e) { e.preventDefault(); addByEmail(); });
    q(".msgx-compose").addEventListener("submit", function (e) { e.preventDefault(); sendCurrent(); });
    q(".msgx-x").onclick = closeThread;
    var ta = q(".msgx-compose textarea");
    ta.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendCurrent(); } });
    ta.addEventListener("input", function () { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 110) + "px"; });
    q(".msgx-attach").onclick = function () { q(".msgx-file").click(); };
    q(".msgx-file").addEventListener("change", function (e) { var f = e.target.files && e.target.files[0]; e.target.value = ""; if (f) attach(f); });
    ta.addEventListener("paste", function (e) {
      var items = (e.clipboardData && e.clipboardData.items) || [];
      for (var i = 0; i < items.length; i++) if (items[i].kind === "file") { var f = items[i].getAsFile(); if (f) { e.preventDefault(); attach(f); return; } }
    });
    // Drop a file anywhere on the panel to attach it (no need for the paperclip).
    root.addEventListener("dragover", function (e) {
      if (!openId || !e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
      e.preventDefault(); e.dataTransfer.dropEffect = "copy"; root.classList.add("dropping");
    });
    root.addEventListener("dragleave", function (e) { if (!root.contains(e.relatedTarget)) root.classList.remove("dropping"); });
    root.addEventListener("drop", function (e) {
      root.classList.remove("dropping");
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || !openId) return;
      e.preventDefault(); e.stopPropagation(); attach(f);
    });
    var em = q(".msgx-emoji");
    em.innerHTML = EMOJI.map(function (x) { return '<button type="button">' + x + "</button>"; }).join("");
    em.addEventListener("click", function (e) {
      if (e.target.tagName !== "BUTTON") return;
      var s = ta.selectionStart || ta.value.length, t = e.target.textContent;
      ta.value = ta.value.slice(0, s) + t + ta.value.slice(ta.selectionEnd || s);
      ta.focus(); ta.selectionStart = ta.selectionEnd = s + t.length;
    });
    q(".msgx-emoji-btn").onclick = function () { em.hidden = !em.hidden; };
    window.addEventListener("focus", function () { if (openId) { markSeen(openId); sendReceipt(); } });
    q(".msgx-thread").addEventListener("click", function (e) {
      var a = e.target.closest && e.target.closest("a.msgx-link");
      if (!a) return;
      e.preventDefault();
      try { backend.openExternal(a.getAttribute("href")); } catch (x) {}
    });

    var jump = document.getElementById("messages-btn") || document.getElementById("btn-messages");
    if (jump) jump.addEventListener("click", popOut);
  }

  // The toolbar button opens the same panel in a pop-up window, from any
  // screen; closing it puts the panel back above the prompt.
  function popOut() {
    if (!root) return;
    var dlg = document.getElementById("msgx-dialog");
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.id = "msgx-dialog";
      dlg.innerHTML = '<div class="msgx-slot"></div><div class="msgx-dialog-foot"><button type="button">Done</button></div>';
      document.body.appendChild(dlg);
      dlg.querySelector("button").onclick = function () { dlg.close(); };
      dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
      dlg.addEventListener("close", function () {
        var anchor = document.getElementById("ask-form") || document.getElementById("universal-form");
        if (anchor && root) anchor.parentNode.insertBefore(root, anchor);
      });
    }
    if (dlg.open) return;
    dlg.querySelector(".msgx-slot").appendChild(root);
    try { dlg.showModal(); } catch (e) {}
    var box = q(".msgx-thread"); if (box) box.scrollTop = box.scrollHeight;
    if (openId) { markSeen(openId); sendReceipt(); }
    try { (openId ? q(".msgx-compose textarea") : q(".msgx-add input")).focus(); } catch (e) {}
  }

  var svcErr = "";   // a standing problem reported by the backend (e.g. quota)
  function err(msg) { var e = q(".msgx-err"); if (e) e.textContent = msg || svcErr || ""; }

  // ---- people strip + badges ----
  function renderPeople() {
    if (!root || !me) return;
    var rows = Object.keys(convs).map(function (id) { return convs[id]; });
    rows.sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });
    var box = q(".msgx-people");
    box.innerHTML = rows.map(function (c) {
      var o = c.other || {};
      return '<button type="button" class="msgx-person' + (c.id === openId ? " active" : "") + (isUnread(c) ? " unread" : "") + '" data-id="' + esc(c.id) + '" title="' + esc(o.email || nm(o)) + '">' +
        (o.photo ? '<img src="' + esc(o.photo) + '" alt="" referrerpolicy="no-referrer">' : '<span class="msgx-av">' + esc(nm(o).slice(0, 1).toUpperCase()) + "</span>") +
        "<span>" + esc(nm(o).split(" ")[0]) + "</span></button>";
    }).join("");
    Array.prototype.forEach.call(box.querySelectorAll(".msgx-person"), function (b) {
      b.onclick = function () { var c = convs[b.getAttribute("data-id")]; if (c) openThread(c.other); };
    });
    var n = rows.filter(isUnread).length;
    var cnt = q(".msgx-count"); cnt.hidden = n === 0; cnt.textContent = String(n);
    var ext = document.getElementById("messages-unread") || document.getElementById("msg-unread");
    if (ext) { ext.hidden = n === 0; ext.textContent = String(n); }
    var jump = document.getElementById("messages-btn") || document.getElementById("btn-messages");
    if (jump) jump.classList.toggle("lit", n > 0);
  }

  function markSeen(id) {
    var c = convs[id]; if (!c) return;
    if ((c.lastAt || 0) > (seen[id] || 0)) { seen[id] = c.lastAt; saveSeen(); renderPeople(); }
  }

  // Tell the other person how far I've read (only while I'm really looking).
  function sendReceipt() {
    if (!openId || !watching() || !items.length) return;
    var newest = 0;
    items.forEach(function (m) { if (m.from !== me.uid && (m.at || 0) > newest) newest = m.at; });
    if (newest && newest > (sentRead[openId] || 0)) { sentRead[openId] = newest; try { backend.markRead(openId, newest); } catch (e) {} }
  }

  // ---- thread ----
  function renderThread() {
    var box = q(".msgx-thread"); if (!box) return;
    var stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    if (!items.length) { box.innerHTML = '<div class="msgx-empty">Say hi 👋</div>'; return; }
    var html = "", lastDay = "", lastMine = -1;
    var otherRead = (convs[openId] && convs[openId].otherRead) || 0;
    items.forEach(function (m, i) { if (m.from === me.uid) lastMine = i; });
    items.forEach(function (m, i) {
      var day = m.at ? dayOf(m.at) : "";
      if (day && day !== lastDay) { html += '<div class="msgx-day">' + esc(day) + "</div>"; lastDay = day; }
      var mine = m.from === me.uid, a = m.att, inner = "";
      if (a && a.data) {
        inner += /^image\//.test(a.type || "")
          ? '<img class="msgx-img" src="' + esc(a.data) + '" alt="' + esc(a.name || "image") + '">'
          : '<a class="msgx-filelink" href="' + esc(a.data) + '" download="' + esc(a.name || "file") + '">📄 ' + esc(a.name || "file") + "</a>";
      }
      if (m.text) inner += '<span class="msgx-text">' + rich(m.text) + "</span>";
      html += '<div class="msgx-row ' + (mine ? "mine" : "theirs") + '"><div class="msgx-bubble' + (a && a.data && !m.text && /^image\//.test(a.type || "") ? " media" : "") + '">' + inner + "</div>" +
        '<div class="msgx-time">' + esc(timeOf(m.at)) +
        (i === lastMine ? " · " + (otherRead >= (m.at || 0) && m.at ? "Read" : "Delivered") : "") + "</div></div>";
    });
    box.innerHTML = html;
    Array.prototype.forEach.call(box.querySelectorAll(".msgx-img"), function (img) {
      img.onclick = function () { var w = window.open(); if (w) w.document.write('<body style="margin:0;background:#111"><img style="max-width:100%" src="' + img.src + '">'); };
      img.onload = function () { if (stick) box.scrollTop = box.scrollHeight; };
    });
    if (stick) box.scrollTop = box.scrollHeight;
  }

  function openThread(other) {
    if (!me || !other || !other.uid) return;
    openOther = other; openId = convIdFor(me.uid, other.uid); items = [];
    q(".msgx-body").hidden = false;
    q(".msgx-who").innerHTML = "<strong>" + esc(nm(other)) + "</strong>" + (other.email ? " <span>" + esc(other.email) + "</span>" : "");
    var box = q(".msgx-thread"); box.innerHTML = '<div class="msgx-empty">Loading…</div>'; box.scrollTop = 0;
    renderPeople(); markSeen(openId);
    Promise.resolve(backend.open(other)).catch(function () { err("Couldn't open that conversation."); });
    setTimeout(function () { try { q(".msgx-compose textarea").focus(); } catch (e) {} }, 50);
  }

  function closeThread() {
    openId = null; openOther = null; items = []; setPending(null);
    q(".msgx-body").hidden = true; q(".msgx-emoji").hidden = true;
    try { backend.close(); } catch (e) {}
    renderPeople();
  }

  function addByEmail() {
    var input = q(".msgx-add input"); err("");
    var email = (input.value || "").trim().toLowerCase();
    if (!me) { err("Sign in first."); return; }
    if (!email || email.indexOf("@") < 0) { err("Enter a Gmail address."); return; }
    if (email === (me.email || "").toLowerCase()) { err("That's you."); return; }
    Promise.resolve(backend.lookup(email)).then(function (other) {
      if (!other || !other.uid) { err("No UAI user with that address yet. They need to open the latest UAI once while signed in."); return; }
      input.value = ""; openThread(other);
    }).catch(function (e) { err("Couldn't look that up (" + ((e && (e.code || e.message)) || "error") + ")."); });
  }

  // ---- attachments ----
  function setPending(att) {
    pending = att;
    var box = q(".msgx-pending"); if (!box) return;
    box.hidden = !att;
    if (!att) { box.innerHTML = ""; return; }
    box.innerHTML = (/^image\//.test(att.type) ? '<img src="' + esc(att.data) + '" alt="">' : "<span>📄 " + esc(att.name) + "</span>") +
      '<button type="button" title="Remove">×</button>';
    box.querySelector("button").onclick = function () { setPending(null); };
  }

  function readDataURL(file) {
    return new Promise(function (res, rej) { var fr = new FileReader(); fr.onload = function () { res(fr.result); }; fr.onerror = rej; fr.readAsDataURL(file); });
  }
  function shrinkImage(dataURL) {
    return new Promise(function (res, rej) {
      var img = new Image();
      img.onload = function () {
        var side = 1400, quality = 0.82, out = "";
        for (var i = 0; i < 7; i++) {
          var k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
          var c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          out = c.toDataURL("image/jpeg", quality);
          if (out.length <= MAX_DATA) return res(out);
          side = Math.round(side * 0.75); quality = Math.max(0.5, quality - 0.07);
        }
        rej(new Error("too big"));
      };
      img.onerror = rej; img.src = dataURL;
    });
  }
  function attach(file) {
    err("");
    var isImg = /^image\//.test(file.type || "");
    if (!isImg && file.size > MAX_FILE) { err("That file is too large to send (limit " + Math.round(MAX_FILE / 1000) + " KB). Photos are resized automatically."); return; }
    readDataURL(file).then(function (data) {
      if (!isImg || (file.type === "image/gif" && data.length <= MAX_DATA)) return { name: file.name || "file", type: file.type || "application/octet-stream", data: data };
      return shrinkImage(data).then(function (small) { return { name: (file.name || "photo").replace(/\.[^.]*$/, "") + ".jpg", type: "image/jpeg", data: small }; });
    }).then(function (att) {
      if (att.data.length > MAX_DATA) { err("That file is too large to send."); return; }
      setPending(att);
    }).catch(function () { err("Couldn't attach that file."); });
  }

  function sendCurrent() {
    var ta = q(".msgx-compose textarea");
    var text = (ta.value || "").trim(), att = pending;
    if ((!text && !att) || !openId) return;
    ta.value = ""; ta.style.height = "auto"; setPending(null); q(".msgx-emoji").hidden = true; err("");
    Promise.resolve(backend.send(openId, text, att)).then(function (ok) {
      if (ok === "quota") { ta.value = text; setPending(att); err(""); return; }
      if (ok === false) throw new Error("failed");
    }).catch(function () { ta.value = text; setPending(att); err("Message didn't send. Try again."); });
  }

  // ---- called by the backend ----
  var ui = {
    setMe: function (user) {
      me = user && user.uid ? user : null;
      if (!me) { convs = {}; if (root) { root.remove(); root = null; } return; }
      mount(); renderPeople();
    },
    setConversations: function (list) {
      if (!me || !Array.isArray(list)) return;
      var next = {};
      list.forEach(function (c) {
        next[c.id] = c;
        var at = c.lastAt || 0;
        if (firstLoad) { notified[c.id] = at; if (seen[c.id] === undefined) seen[c.id] = at; return; }
        if (at > (notified[c.id] || 0)) {
          notified[c.id] = at;
          if (c.lastFrom && c.lastFrom !== me.uid && !(openId === c.id && watching())) {
            try { backend.notify(nm(c.other), c.lastText || "Sent an attachment"); } catch (e) {}
          }
        }
      });
      convs = next; firstLoad = false; saveSeen();
      if (openId && watching()) { markSeen(openId); if (items.length) sendReceipt(); }
      renderPeople();
      if (openId && items.length) renderThread();   // refresh the Read/Delivered line
    },
    setThread: function (convId, list) {
      if (convId !== openId) return;
      items = list || [];
      renderThread();
      if (watching()) { markSeen(openId); sendReceipt(); }
    },
  };
  ui.setError = function (msg) { svcErr = msg || ""; err(""); };
  backend.start(ui);
})();
