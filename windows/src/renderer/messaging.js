"use strict";
// UAI Messages (Windows) — iMessage-style 1:1 chat between UAI users, over the
// same Firestore as the web/Mac apps. The main process does the REST calls
// (window.api.msg*); this renders the UI and polls: conversation list every ~8s,
// open thread every ~3s (no live listener over REST).

(function () {
  var api = window.api;
  if (!api || !api.msgConversations) return;

  var me = null;                 // { uid, email, name, photo }
  var convs = {};                // id -> conversation
  var lastSeen = {};             // id -> last message time shown
  var openId = null, openOther = null;
  var firstLoad = true;
  var convTimer = null, msgTimer = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); }
  function name(o) { return (o && (o.name || o.email)) || "Someone"; }
  function dlg() { return $("messages-dialog"); }
  function isOpen() { var d = dlg(); return d && d.open; }

  function fmtTime(ms) {
    if (!ms) return "";
    var d = new Date(ms), now = new Date();
    return d.toDateString() === now.toDateString()
      ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  // ---- list + badge ----
  function renderList() {
    var list = $("msg-list"); if (!list) return;
    var rows = Object.keys(convs).map(function (id) { return convs[id]; });
    rows.sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });
    if (!rows.length) { list.innerHTML = '<div class="msg-empty small">No conversations yet.</div>'; return; }
    list.innerHTML = rows.map(function (c) {
      var o = c.other || {};
      var unread = (c.lastAt || 0) > (lastSeen[c.id] || 0) && c.lastFrom && c.lastFrom !== me.uid;
      return '<button class="msg-conv' + (c.id === openId ? " active" : "") + (unread ? " unread" : "") + '" data-id="' + esc(c.id) + '">' +
        (o.photo ? '<img src="' + esc(o.photo) + '" alt="">' : '<span class="msg-avatar">' + esc(name(o).slice(0, 1).toUpperCase()) + "</span>") +
        '<span class="msg-conv-text"><span class="msg-conv-name">' + esc(name(o)) + "</span>" +
        '<span class="msg-conv-prev">' + esc(c.lastText || "").slice(0, 60) + "</span></span></button>";
    }).join("");
    Array.prototype.forEach.call(list.querySelectorAll(".msg-conv"), function (b) {
      b.onclick = function () { var c = convs[b.getAttribute("data-id")]; if (c) openConversation(c.other); };
    });
  }

  function refreshBadge() {
    var n = 0;
    Object.keys(convs).forEach(function (id) {
      var c = convs[id];
      if (c.lastFrom && c.lastFrom !== me.uid && (c.lastAt || 0) > (lastSeen[id] || 0)) n++;
    });
    var el = $("msg-unread");
    if (el) { if (n > 0) { el.hidden = false; el.textContent = String(n); } else { el.hidden = true; } }
  }

  // ---- polling ----
  async function refreshConversations() {
    if (!me) return;
    var list = await api.msgConversations();
    if (!Array.isArray(list)) return;
    list.forEach(function (c) {
      convs[c.id] = c;
      if (firstLoad) { lastSeen[c.id] = Math.max(lastSeen[c.id] || 0, c.lastAt || 0); return; }
      var incoming = (c.lastAt || 0) > 0 && c.lastFrom !== me.uid && (c.lastAt || 0) > (lastSeen[c.id] || 0);
      if (incoming) {
        var lookingAtIt = isOpen() && openId === c.id && document.hasFocus();
        if (!lookingAtIt) { try { api.notify({ title: name(c.other), body: c.lastText || "New message" }); } catch (e) {} }
      }
    });
    firstLoad = false;
    if (isOpen()) renderList();
    refreshBadge();
  }

  async function refreshThread() {
    if (!openId) return;
    var items = await api.msgThread(openId);
    if (!Array.isArray(items)) return;
    renderThread(items);
    var newest = items.length ? (items[items.length - 1].at || 0) : 0;
    if (newest) lastSeen[openId] = Math.max(lastSeen[openId] || 0, newest);
    refreshBadge();
    if (isOpen()) renderList();
  }

  function renderThread(items) {
    var box = $("msg-thread"); if (!box) return;
    if (!items.length) { box.innerHTML = '<div class="msg-empty small">Say hi 👋</div>'; return; }
    box.innerHTML = items.map(function (m) {
      var mine = m.from === me.uid;
      return '<div class="msg-bubble ' + (mine ? "mine" : "theirs") + '"><span class="msg-body">' + esc(m.text) +
        '</span><span class="msg-time">' + fmtTime(m.at) + "</span></div>";
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  // ---- open / send ----
  async function openConversation(other) {
    if (!me || !other || !other.uid) return;
    openOther = other;
    openId = [me.uid, other.uid].sort().join("__");
    if (!isOpen()) { try { dlg().showModal(); } catch (e) {} }
    var head = $("msg-thread-head");
    head.innerHTML = (other.photo ? '<img src="' + esc(other.photo) + '" alt="">' : "") +
      "<strong>" + esc(name(other)) + "</strong>" + (other.email ? '<span class="muted small">' + esc(other.email) + "</span>" : "");
    $("msg-compose").hidden = false;
    $("msg-thread").innerHTML = '<div class="msg-empty small">Loading…</div>';
    await api.msgEnsure(other);
    await refreshThread();
    lastSeen[openId] = Math.max(lastSeen[openId] || 0, (convs[openId] && convs[openId].lastAt) || 0);
    refreshBadge(); renderList();
    if (msgTimer) clearInterval(msgTimer);
    msgTimer = setInterval(refreshThread, 3000);
  }

  async function addByEmail() {
    var input = $("msg-add-email"), err = $("msg-add-err");
    err.textContent = "";
    var email = (input.value || "").trim().toLowerCase();
    if (!email || email.indexOf("@") < 0) { err.textContent = "Enter a Gmail address."; return; }
    if (me && email === (me.email || "").toLowerCase()) { err.textContent = "That's you."; return; }
    var other = await api.msgLookup(email);
    if (!other || !other.uid) { err.textContent = "No UAI user with that address yet. They need to sign into UAI once."; return; }
    input.value = "";
    openConversation(other);
  }

  async function sendCurrent() {
    var ta = $("msg-text");
    var text = (ta.value || "").trim();
    if (!text || !openId) return;
    ta.value = "";
    var ok = await api.msgSend(openId, text);
    if (ok) { await refreshThread(); if (convs[openId]) { convs[openId].lastAt = Date.now(); convs[openId].lastText = text; convs[openId].lastFrom = me.uid; lastSeen[openId] = Date.now(); } }
    else { ta.value = text; var err = $("msg-add-err"); if (err) err.textContent = "Send failed."; }
  }

  function openPanel() {
    if (!me) return;
    try { dlg().showModal(); } catch (e) {}
    Object.keys(convs).forEach(function (id) { lastSeen[id] = Math.max(lastSeen[id] || 0, convs[id].lastAt || 0); });
    refreshBadge(); renderList();
  }

  // ---- wire up ----
  function wire() {
    var btn = $("btn-messages"); if (btn) btn.onclick = openPanel;
    var close = $("msg-close"); if (close) close.onclick = function () { try { dlg().close(); } catch (e) {} };
    var add = $("msg-add"); if (add) add.addEventListener("submit", function (e) { e.preventDefault(); addByEmail(); });
    var comp = $("msg-compose"); if (comp) comp.addEventListener("submit", function (e) { e.preventDefault(); sendCurrent(); });
    var ta = $("msg-text");
    if (ta) ta.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendCurrent(); } });
  }

  async function boot() {
    wire();
    try { me = await api.authCurrent(); } catch (e) { me = null; }
    if (!me || !me.uid) { setTimeout(boot, 1500); return; }   // wait for sign-in
    try { await api.msgPublishSelf(); } catch (e) {}
    await refreshConversations();
    if (convTimer) clearInterval(convTimer);
    convTimer = setInterval(refreshConversations, 8000);
  }
  boot();
})();
