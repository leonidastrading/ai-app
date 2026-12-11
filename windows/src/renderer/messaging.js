"use strict";
// Windows backend for UAI Messages (the panel itself is messages-ui.js, shared
// with the web app). The main process makes the Firestore REST calls; with no
// live listener over REST, this polls: conversations every 6s, the open thread
// every 2.5s.
(function () {
  var api = window.api;
  if (!api || !api.msgConversations) return;
  var ui = null, me = null, openId = null, convTimer = null, msgTimer = null;

  async function pollConvs() { try { var l = await api.msgConversations(); if (Array.isArray(l)) ui.setConversations(l); } catch (e) {} }
  async function pollThread() { var id = openId; if (!id) return; try { var t = await api.msgThread(id); if (id === openId && Array.isArray(t)) ui.setThread(id, t); } catch (e) {} }

  window.UAIMsgBackend = {
    start: function (u) {
      ui = u;
      var btn = document.getElementById("btn-messages");
      if (btn) btn.addEventListener("click", function () { try { select("__universal__"); } catch (e) {} });
      (async function wait() {
        try { me = await api.authCurrent(); } catch (e) { me = null; }
        if (!me || !me.uid) return setTimeout(wait, 1500);
        ui.setMe(me);
        try { await api.msgPublishSelf(); } catch (e) {}
        await pollConvs();
        convTimer = setInterval(pollConvs, 6000);
      })();
    },
    lookup: function (email) { return api.msgLookup(email); },
    open: async function (other) {
      openId = [me.uid, other.uid].sort().join("__");
      if (msgTimer) clearInterval(msgTimer);
      await api.msgEnsure(other);
      await pollThread();
      msgTimer = setInterval(pollThread, 2500);
    },
    close: function () { openId = null; if (msgTimer) { clearInterval(msgTimer); msgTimer = null; } },
    send: async function (convId, text, att) {
      var ok = await api.msgSend(convId, text, att || null);
      if (ok) { pollThread(); pollConvs(); }
      return ok;
    },
    markRead: function (convId, at) { api.msgMarkRead(convId, at); },
    notify: function (title, body) { api.notify({ title: title, body: body }); },
    openExternal: function (url) { api.openExternal(url); },
  };
})();
