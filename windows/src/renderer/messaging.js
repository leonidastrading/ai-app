"use strict";
// Windows backend for UAI Messages (the panel itself is messages-ui.js, shared
// with the web app). The main process makes the Firestore REST calls. REST has
// no live listener, so this polls the conversation list, and every document a
// poll returns counts against Firestore's daily quota. So the pace adapts:
// quick while a chat is going, slow when idle, slower in the background. The
// open thread is only re-read when its conversation reports a new message.
(function () {
  var api = window.api;
  if (!api || !api.msgConversations) return;
  var ui = null, me = null, openId = null, timer = null;
  var lastPoll = 0, lastActivity = 0, polling = false, syncedAt = {};
  var HOT = 4000, ACTIVE = 15000, IDLE = 45000, HOT_FOR = 120000;
  var QUOTA = "Messages are paused: today's free Firebase limit is used up. They come back when it resets (around midnight Pacific).";

  function bump() { lastActivity = Date.now(); }
  function interval() {
    if (Date.now() - lastActivity < HOT_FOR) return HOT;
    return document.hasFocus() ? ACTIVE : IDLE;
  }
  function flag(r) { var q = !!(r && r.error === "quota"); if (ui.setError) ui.setError(q ? QUOTA : ""); return q; }

  async function pollConvs() {
    if (polling) return; polling = true; lastPoll = Date.now();
    try {
      var l = await api.msgConversations();
      if (!flag(l) && Array.isArray(l)) {
        var changed = false;
        l.forEach(function (c) {
          if (syncedAt[c.id] === undefined) { syncedAt[c.id] = c.lastAt; return; }
          if (c.lastAt !== syncedAt[c.id]) { syncedAt[c.id] = c.lastAt; bump(); if (c.id === openId) changed = true; }
        });
        ui.setConversations(l);
        if (changed) await pollThread();
      }
    } catch (e) {}
    polling = false;
  }
  async function pollThread() {
    var id = openId; if (!id) return;
    try { var t = await api.msgThread(id); if (!flag(t) && id === openId && Array.isArray(t)) ui.setThread(id, t); } catch (e) {}
  }
  function tick() { if (Date.now() - lastPoll >= interval()) pollConvs(); }

  window.UAIMsgBackend = {
    start: function (u) {
      ui = u;
      (async function wait() {
        try { me = await api.authCurrent(); } catch (e) { me = null; }
        if (!me || !me.uid) return setTimeout(wait, 1500);
        ui.setMe(me);
        try { await api.msgPublishSelf(); } catch (e) {}
        await pollConvs();
        timer = setInterval(tick, 2000);
        window.addEventListener("focus", function () { if (Date.now() - lastPoll > 3000) pollConvs(); });
      })();
    },
    lookup: function (email) { return api.msgLookup(email); },
    open: async function (other) {
      openId = [me.uid, other.uid].sort().join("__");
      bump();
      await api.msgEnsure(other);
      await pollThread();
    },
    close: function () { openId = null; },
    send: async function (convId, text, att) {
      bump();
      var ok = await api.msgSend(convId, text, att || null);
      if (ok === "quota") { if (ui.setError) ui.setError(QUOTA); return "quota"; }
      if (ok) { await pollThread(); pollConvs(); }
      return ok;
    },
    markRead: function (convId, at) { api.msgMarkRead(convId, at); },
    notify: function (title, body) { api.notify({ title: title, body: body }); },
    openExternal: function (url) { api.openExternal(url); },
  };
})();
