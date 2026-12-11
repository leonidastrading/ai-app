"use strict";
// Web backend for UAI Messages (see messages-ui.js for the panel itself).
// Firestore model, shared with the Mac and Windows apps:
//   directory/{emailLower}            { uid, email, name, photo, at }
//   conversations/{convId}            { participants, members, last:{text,at,from}, read_<uid>: ms, at }
//   conversations/{convId}/messages/* { from, text, at, att?:{name,type,data} }
// convId = the two uids sorted and joined with "__".
(function () {
  if (!window.firebase) return;
  var db = null, me = null, ui = null, convUnsub = null, msgUnsub = null;
  var FV = function () { return firebase.firestore.FieldValue; };
  var QUOTA = "Messages are paused: today's free Firebase limit is used up. They come back when it resets (around midnight Pacific).";
  function isQuota(e) { return !!e && (e.code === "resource-exhausted" || /quota|resource.?exhausted/i.test(String(e.message || ""))); }
  function fail(e) { if (ui && ui.setError) ui.setError(isQuota(e) ? QUOTA : ""); }
  function ok() { if (ui && ui.setError) ui.setError(""); }
  function ms(at) { try { return at && at.toMillis ? at.toMillis() : 0; } catch (e) { return 0; } }

  function mountButton() {
    if (document.getElementById("messages-btn")) return;
    var bar = document.querySelector(".topbar"); if (!bar) return;
    var btn = document.createElement("button");
    btn.id = "messages-btn"; btn.className = "ghost"; btn.type = "button";
    btn.innerHTML = '💬 Messages <span id="messages-unread" class="msg-unread" hidden>0</span>';
    var settings = document.getElementById("settings-btn");
    if (settings) bar.insertBefore(btn, settings); else bar.appendChild(btn);
    btn.addEventListener("click", function () { try { if (window.Notification && Notification.permission === "default") Notification.requestPermission(); } catch (e) {} });
  }

  window.UAIMsgBackend = {
    start: function (u) {
      ui = u;
      (function wait() {
        try { if (!firebase.apps.length) throw 0; db = firebase.firestore(); } catch (e) { return setTimeout(wait, 400); }
        firebase.auth().onAuthStateChanged(function (user) {
          if (convUnsub) { convUnsub(); convUnsub = null; }
          if (msgUnsub) { msgUnsub(); msgUnsub = null; }
          if (!user) { me = null; ui.setMe(null); var b = document.getElementById("messages-btn"); if (b) b.remove(); return; }
          me = { uid: user.uid, email: user.email || "", name: user.displayName || "", photo: user.photoURL || "" };
          mountButton();
          ui.setMe(me);
          db.collection("directory").doc(me.email.toLowerCase()).set(
            { uid: me.uid, email: me.email, name: me.name, photo: me.photo, at: FV().serverTimestamp() }, { merge: true }).catch(function () {});
          convUnsub = db.collection("conversations").where("participants", "array-contains", me.uid).onSnapshot(function (qs) {
            var list = [];
            qs.forEach(function (doc) {
              var d = doc.data({ serverTimestamps: "estimate" }) || {};
              var ouid = (d.participants || []).filter(function (x) { return x !== me.uid; })[0] || "";
              var m = (d.members && d.members[ouid]) || {};
              list.push({ id: doc.id, other: { uid: ouid, email: m.email || "", name: m.name || "", photo: m.photo || "" },
                lastText: (d.last && d.last.text) || "", lastFrom: (d.last && d.last.from) || "", lastAt: ms(d.last && d.last.at),
                otherRead: Number(d["read_" + ouid] || 0) });
            });
            ok(); ui.setConversations(list);
          }, fail);
        });
      })();
    },
    lookup: function (email) {
      return db.collection("directory").doc(email).get().then(function (s) { return s.exists ? s.data() : null; });
    },
    open: function (other) {
      var id = [me.uid, other.uid].sort().join("__"), ref = db.collection("conversations").doc(id), members = {};
      members[me.uid] = { email: me.email, name: me.name, photo: me.photo };
      members[other.uid] = { email: other.email || "", name: other.name || "", photo: other.photo || "" };
      if (msgUnsub) { msgUnsub(); msgUnsub = null; }
      return ref.set({ participants: [me.uid, other.uid].sort(), members: members, at: FV().serverTimestamp() }, { merge: true }).then(function () {
        msgUnsub = ref.collection("messages").orderBy("at", "asc").limitToLast(80).onSnapshot(function (qs) {
          var items = [];
          qs.forEach(function (doc) {
            var d = doc.data({ serverTimestamps: "estimate" });
            items.push({ id: doc.id, from: d.from, text: d.text || "", at: ms(d.at), att: d.att || null });
          });
          ui.setThread(id, items);
        }, fail);
      });
    },
    close: function () { if (msgUnsub) { msgUnsub(); msgUnsub = null; } },
    send: function (convId, text, att) {
      var ref = db.collection("conversations").doc(convId);
      var msg = { from: me.uid, text: text || "", at: FV().serverTimestamp() };
      if (att) msg.att = { name: att.name, type: att.type, data: att.data };
      return ref.collection("messages").add(msg).then(function () {
        return ref.set({ last: { text: text || "📎 Attachment", from: me.uid, at: FV().serverTimestamp() }, at: FV().serverTimestamp() }, { merge: true });
      }).then(function () { return true; }, function (e) { if (isQuota(e)) { fail(e); return "quota"; } throw e; });
    },
    markRead: function (convId, at) {
      var patch = {}; patch["read_" + me.uid] = at;
      db.collection("conversations").doc(convId).set(patch, { merge: true }).catch(function () {});
    },
    notify: function (title, body) {
      try {
        var t = document.getElementById("toast");
        if (t) { t.textContent = "💬 " + title + ": " + body; t.classList.add("show"); setTimeout(function () { t.classList.remove("show"); }, 3500); }
        if (window.Notification && Notification.permission === "granted") new Notification(title, { body: body, icon: "icon.png" });
      } catch (e) {}
    },
    openExternal: function (url) { window.open(url, "_blank", "noopener"); },
  };
})();
