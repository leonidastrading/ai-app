"use strict";
// UAI Messages — iMessage-style 1:1 chat between UAI users, over the same
// Firebase this app already uses. You add someone by their Google (Gmail)
// address; if they've signed into UAI, a conversation opens and messages are
// delivered in real time via Firestore. No real email is sent.
//
// Data model (see firestore.rules):
//   directory/{emailLower}            { uid, email, name, photo, at }
//   conversations/{convId}            { participants:[uidA,uidB], members:{uid:{...}}, last:{text,at,from}, at }
//   conversations/{convId}/messages/* { from, text, at }           (at = serverTimestamp)
// convId is the two uids sorted and joined with "__", so both sides derive the
// same id without a lookup.

(function () {
  if (!window.firebase) return;

  var db, me = null;
  var convUnsub = null, msgUnsub = null;
  var openConvId = null, openOther = null;
  var convs = {};            // convId -> conversation doc data
  var lastSeen = {};         // convId -> last message time we've shown (for unread)
  var started = false;

  function ready() {
    try {
      if (!firebase.apps || !firebase.apps.length) return false;
      db = firebase.firestore();
      return true;
    } catch (e) { return false; }
  }

  function emailKey(s) { return String(s || "").trim().toLowerCase(); }
  function convIdFor(a, b) { return [a, b].sort().join("__"); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }); }
  function timeMs(at) { try { return at && at.toMillis ? at.toMillis() : (at && at.seconds ? at.seconds * 1000 : 0); } catch (e) { return 0; } }
  function fmtTime(ms) {
    if (!ms) return "";
    var d = new Date(ms), now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    return sameDay ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                   : d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  // ---- UI scaffolding ---------------------------------------------------
  function mountButton() {
    if (document.getElementById("messages-btn")) return;
    var bar = document.querySelector(".topbar");
    if (!bar) return;
    var btn = document.createElement("button");
    btn.id = "messages-btn";
    btn.className = "ghost";
    btn.type = "button";
    btn.innerHTML = 'Messages <span id="messages-unread" class="msg-unread" hidden>0</span>';
    // Put it just before Settings for a predictable spot.
    var settings = document.getElementById("settings-btn");
    if (settings) bar.insertBefore(btn, settings); else bar.appendChild(btn);
    btn.onclick = openPanel;
  }

  function panel() { return document.getElementById("messenger"); }
  function mountPanel() {
    if (panel()) return;
    var dlg = document.createElement("dialog");
    dlg.id = "messenger";
    dlg.innerHTML =
      '<div class="msg-wrap">' +
      '  <aside class="msg-side">' +
      '    <div class="msg-side-head"><strong>Messages</strong><button value="close" class="ghost small" id="msg-close">Close</button></div>' +
      '    <form id="msg-add" class="msg-add"><input id="msg-add-email" type="email" placeholder="Add by Gmail address…" autocomplete="off"><button class="primary small" type="submit">Add</button></form>' +
      '    <p id="msg-add-err" class="msg-add-err"></p>' +
      '    <div id="msg-list" class="msg-list"></div>' +
      '  </aside>' +
      '  <section class="msg-main">' +
      '    <div id="msg-thread-head" class="msg-thread-head"></div>' +
      '    <div id="msg-thread" class="msg-thread"><div class="msg-empty">Pick a conversation, or add someone by their Gmail address.</div></div>' +
      '    <form id="msg-compose" class="msg-compose" hidden><textarea id="msg-text" rows="1" placeholder="Message…"></textarea><button class="primary" type="submit">Send</button></form>' +
      '  </section>' +
      "</div>";
    document.body.appendChild(dlg);

    dlg.querySelector("#msg-close").onclick = function () { try { dlg.close(); } catch (e) {} };
    document.getElementById("msg-add").addEventListener("submit", function (e) { e.preventDefault(); addByEmail(); });
    document.getElementById("msg-compose").addEventListener("submit", function (e) { e.preventDefault(); sendCurrent(); });
    var ta = document.getElementById("msg-text");
    ta.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendCurrent(); }
    });
  }

  function openPanel() {
    if (!me) return;
    mountPanel();
    clearUnread();
    try { panel().showModal(); } catch (e) {}
    renderList();
  }

  // ---- directory (email -> uid) ----------------------------------------
  function publishSelf() {
    if (!me) return;
    db.collection("directory").doc(emailKey(me.email)).set({
      uid: me.uid, email: me.email || "", name: me.displayName || "", photo: me.photoURL || "",
      at: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(function () {});
  }

  function addByEmail() {
    var input = document.getElementById("msg-add-email");
    var err = document.getElementById("msg-add-err");
    err.textContent = "";
    var email = emailKey(input.value);
    if (!email || email.indexOf("@") < 0) { err.textContent = "Enter a Gmail address."; return; }
    if (email === emailKey(me.email)) { err.textContent = "That's you."; return; }
    db.collection("directory").doc(email).get().then(function (snap) {
      if (!snap.exists) { err.textContent = "No UAI user with that address yet. They need to sign into UAI once."; return; }
      var other = snap.data();
      openConversation(other.uid, other);
      input.value = "";
    }).catch(function (e) {
      err.textContent = "Couldn't look that up (" + ((e && e.code) || "error") + "). Check your Firestore rules.";
    });
  }

  // ---- conversations ----------------------------------------------------
  function watchConversations() {
    if (convUnsub) convUnsub();
    convUnsub = db.collection("conversations")
      .where("participants", "array-contains", me.uid)
      .onSnapshot(function (qs) {
        qs.forEach(function (doc) {
          var d = doc.data() || {};
          var prev = convs[doc.id];
          convs[doc.id] = d;
          // Incoming-message notify: last message newer than what we've seen,
          // and not from us, and not the thread that's open & focused.
          var lt = timeMs(d.last && d.last.at);
          if (lt && d.last && d.last.from !== me.uid && lt > (lastSeen[doc.id] || 0)) {
            var open = (openConvId === doc.id) && panel() && panel().open;
            if (!open) notifyIncoming(doc.id, d);
          }
          if (prev === undefined && lastSeen[doc.id] === undefined) lastSeen[doc.id] = lt; // don't alert on first load
        });
        renderList();
        refreshBadge();
      }, function () {});
  }

  function otherOf(d) {
    var ids = (d.participants || []).filter(function (u) { return u !== me.uid; });
    var ouid = ids[0];
    var m = (d.members && d.members[ouid]) || {};
    return { uid: ouid, name: m.name || m.email || "Someone", email: m.email || "", photo: m.photo || "" };
  }

  function renderList() {
    var list = document.getElementById("msg-list");
    if (!list) return;
    var rows = Object.keys(convs).map(function (id) { return { id: id, d: convs[id] }; });
    rows.sort(function (a, b) { return timeMs(b.d.last && b.d.last.at) - timeMs(a.d.last && a.d.last.at); });
    if (!rows.length) { list.innerHTML = '<div class="msg-empty small">No conversations yet.</div>'; return; }
    list.innerHTML = rows.map(function (r) {
      var o = otherOf(r.d);
      var unread = timeMs(r.d.last && r.d.last.at) > (lastSeen[r.id] || 0) && r.d.last && r.d.last.from !== me.uid;
      var preview = (r.d.last && r.d.last.text) || "";
      return '<button class="msg-conv' + (r.id === openConvId ? " active" : "") + (unread ? " unread" : "") + '" data-uid="' + esc(o.uid) + '">' +
        (o.photo ? '<img src="' + esc(o.photo) + '" alt="">' : '<span class="msg-avatar">' + esc((o.name || "?").slice(0, 1).toUpperCase()) + "</span>") +
        '<span class="msg-conv-text"><span class="msg-conv-name">' + esc(o.name) + "</span>" +
        '<span class="msg-conv-prev">' + esc(preview).slice(0, 60) + "</span></span></button>";
    }).join("");
    Array.prototype.forEach.call(list.querySelectorAll(".msg-conv"), function (b) {
      b.onclick = function () {
        var uid = b.getAttribute("data-uid");
        var d = convs[convIdFor(me.uid, uid)];
        openConversation(uid, d ? otherOf(d) : { uid: uid, name: "Someone" });
      };
    });
  }

  function openConversation(otherUid, other) {
    openOther = other || { uid: otherUid, name: "Someone" };
    openConvId = convIdFor(me.uid, otherUid);
    mountPanel();
    try { if (!panel().open) panel().showModal(); } catch (e) {}

    // Ensure the conversation doc exists with both members' cards.
    var ref = db.collection("conversations").doc(openConvId);
    ref.set({
      participants: [me.uid, otherUid],
      members: (function () {
        var m = {};
        m[me.uid] = { email: me.email || "", name: me.displayName || "", photo: me.photoURL || "" };
        m[otherUid] = { email: openOther.email || "", name: openOther.name || "", photo: openOther.photo || "" };
        return m;
      })(),
      at: firebase.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(function () {});

    var head = document.getElementById("msg-thread-head");
    head.innerHTML = (openOther.photo ? '<img src="' + esc(openOther.photo) + '" alt="">' : "") +
      "<strong>" + esc(openOther.name) + "</strong>" + (openOther.email ? '<span class="muted small">' + esc(openOther.email) + "</span>" : "");
    document.getElementById("msg-compose").hidden = false;
    document.getElementById("msg-thread").innerHTML = '<div class="msg-empty small">Loading…</div>';

    if (msgUnsub) msgUnsub();
    msgUnsub = ref.collection("messages").orderBy("at", "asc").onSnapshot(function (qs) {
      var items = [];
      qs.forEach(function (doc) { items.push(doc.data()); });
      renderThread(items);
      // Mark the newest as seen (we're looking at it).
      var newest = items.length ? timeMs(items[items.length - 1].at) : 0;
      if (newest) lastSeen[openConvId] = Math.max(lastSeen[openConvId] || 0, newest);
      refreshBadge(); renderList();
    }, function () {});
    clearUnread();
    renderList();
  }

  function renderThread(items) {
    var box = document.getElementById("msg-thread");
    if (!box) return;
    if (!items.length) { box.innerHTML = '<div class="msg-empty small">Say hi 👋</div>'; return; }
    box.innerHTML = items.map(function (m) {
      var mine = m.from === me.uid;
      return '<div class="msg-bubble ' + (mine ? "mine" : "theirs") + '">' +
        '<span class="msg-body">' + esc(m.text) + "</span>" +
        '<span class="msg-time">' + fmtTime(timeMs(m.at)) + "</span></div>";
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  function sendCurrent() {
    var ta = document.getElementById("msg-text");
    var text = (ta.value || "").trim();
    if (!text || !openConvId || !openOther) return;
    ta.value = "";
    var ref = db.collection("conversations").doc(openConvId);
    ref.collection("messages").add({
      from: me.uid, text: text, at: firebase.firestore.FieldValue.serverTimestamp(),
    }).then(function () {
      ref.set({ last: { text: text, from: me.uid, at: firebase.firestore.FieldValue.serverTimestamp() }, at: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(function () {});
    }).catch(function (e) {
      ta.value = text;
      var head = document.getElementById("msg-thread-head");
      if (head) head.insertAdjacentHTML("beforeend", '<span class="msg-add-err">send failed (' + ((e && e.code) || "error") + ")</span>");
    });
  }

  // ---- unread / notify --------------------------------------------------
  function notifyIncoming(convId, d) {
    var o = otherOf(d);
    var text = (d.last && d.last.text) || "New message";
    try {
      var t = document.getElementById("toast");
      if (t) { t.textContent = "💬 " + o.name + ": " + text; t.classList.add("show"); clearTimeout(notifyIncoming._t); notifyIncoming._t = setTimeout(function () { t.classList.remove("show"); }, 3200); }
    } catch (e) {}
    try { document.title = "💬 " + o.name + " — UAI"; } catch (e) {}
    refreshBadge();
  }
  function refreshBadge() {
    var n = 0;
    Object.keys(convs).forEach(function (id) {
      var d = convs[id];
      if (d.last && d.last.from !== me.uid && timeMs(d.last.at) > (lastSeen[id] || 0)) n++;
    });
    var el = document.getElementById("messages-unread");
    if (el) { if (n > 0) { el.hidden = false; el.textContent = String(n); } else { el.hidden = true; } }
    if (n === 0) { try { document.title = "UAI"; } catch (e) {} }
  }
  function clearUnread() {
    Object.keys(convs).forEach(function (id) { lastSeen[id] = Math.max(lastSeen[id] || 0, timeMs(convs[id].last && convs[id].last.at)); });
    refreshBadge();
  }

  // ---- boot -------------------------------------------------------------
  function boot() {
    if (!ready()) { setTimeout(boot, 400); return; }
    firebase.auth().onAuthStateChanged(function (user) {
      if (!user) {
        me = null;
        if (convUnsub) { convUnsub(); convUnsub = null; }
        if (msgUnsub) { msgUnsub(); msgUnsub = null; }
        convs = {}; openConvId = null;
        var b = document.getElementById("messages-btn"); if (b) b.remove();
        return;
      }
      me = user;
      mountButton();
      publishSelf();
      watchConversations();
    });
  }
  boot();
})();
