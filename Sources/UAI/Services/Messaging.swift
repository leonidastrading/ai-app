import Foundation
import AppKit

// UAI Messages — iMessage-style 1:1 chat between UAI users, over the same
// Firestore the rest of the app uses. Mirrors the web data model exactly so a
// message sent on any platform reaches the others:
//   directory/{emailLower}            { uid, email, name, photo, at }
//   conversations/{convId}            { participants:[uidA,uidB], members:{uid:{...}}, last:{text,at,from}, at }
//   conversations/{convId}/messages/* { from, text, at }
// convId = the two uids sorted and joined with "__". REST has no live listener,
// so the conversation list is polled, and every document a poll returns counts
// against Firestore's daily quota. So the pace adapts (quick while a chat is
// going, slow when idle, slower in the background), and the open thread is only
// re-read when its conversation reports a new message.

struct ChatContact: Identifiable, Hashable {
    var uid: String; var email: String; var name: String; var photo: String
    var id: String { uid }
    var displayName: String { name.isEmpty ? (email.isEmpty ? "Someone" : email) : name }
}

struct ChatMessage: Identifiable, Hashable {
    var id: String; var from: String; var text: String; var at: Double
    var attName: String = ""; var attType: String = ""
    var hasAttachment: Bool { !attName.isEmpty || !attType.isEmpty }
    var isImage: Bool { attType.hasPrefix("image/") }
}

/// A file about to be sent. `dataURL` is "data:<mime>;base64,…" and is stored
/// inline in the message, so it has to stay small (see Messaging.maxDataURL).
struct ChatAttachment: Equatable {
    var name: String; var type: String; var dataURL: String
}

struct Conversation: Identifiable, Hashable {
    var id: String; var participants: [String]; var other: ChatContact
    var lastText: String; var lastAt: Double; var lastFrom: String
    var otherRead: Double = 0
}

@MainActor
final class Messaging: ObservableObject {
    let auth: AuthStore

    @Published private(set) var conversations: [Conversation] = []
    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var openConvId: String?
    @Published private(set) var openOther: ChatContact?
    @Published private(set) var unread = 0
    @Published var lookupError: String?
    /// A standing problem with the service itself (the daily quota), shown in the panel.
    @Published private(set) var serviceError: String?
    static let quotaMessage = "Messages are paused: today's free Firebase limit is used up. They come back when it resets (around midnight Pacific)."

    /// Set by the panel while it is on screen, so "you're looking at it" is true
    /// only then (drives unread, notifications and read receipts).
    var visiblePanels = 0
    var panelVisible: Bool { visiblePanels > 0 }
    static let maxDataURL = 700_000
    static let maxFileBytes = 500_000

    private var attData: [String: String] = [:]      // message id -> data URL
    private var images: [String: NSImage] = [:]
    private var sentRead: [String: Double] = [:]
    private var lastSeen: [String: Double] = [:]
    private var convTimer: Timer?
    private var threadCache: [String: [ChatMessage]] = [:]   // what's loaded per conversation
    private var syncedAt: [String: Double] = [:]             // conversation lastAt the cache reflects
    private var lastPoll = Date.distantPast
    private var lastActivity = Date.distantPast
    private var polling = false
    private var notified: [String: Double] = [:]             // newest lastAt already announced
    private var activeObserver: NSObjectProtocol?
    static let threadFull = 80, threadTail = 12
    private var started = false
    private var firstConvLoad = true

    init(auth: AuthStore) { self.auth = auth }

    private var base: String {
        "https://firestore.googleapis.com/v1/projects/\(CloudConfig.projectId)/databases/(default)/documents"
    }

    // MARK: lifecycle

    func startAfterSignIn() {
        guard !started else { return }
        started = true
        Task { await publishSelf(); await refreshConversations() }
        convTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.tick() }
        }
        activeObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self, Date().timeIntervalSince(self.lastPoll) > 3 else { return }
                await self.refreshConversations()
            }
        }
    }

    /// Seconds between conversation polls: quick for two minutes after anything
    /// happens, slow while the app is merely open, slower in the background.
    private var pollInterval: TimeInterval {
        if Date().timeIntervalSince(lastActivity) < 120 { return 4 }
        return NSApp.isActive ? 15 : 45
    }
    private func bump() { lastActivity = Date() }
    private func tick() async {
        guard Date().timeIntervalSince(lastPoll) >= pollInterval else { return }
        await refreshConversations()
    }

    func stop() {
        convTimer?.invalidate(); convTimer = nil
        if let o = activeObserver { NotificationCenter.default.removeObserver(o); activeObserver = nil }
        threadCache = [:]; syncedAt = [:]; notified = [:]; serviceError = nil
        started = false; firstConvLoad = true
        conversations = []; messages = []; openConvId = nil; openOther = nil; unread = 0; lastSeen = [:]
        attData = [:]; images = [:]; sentRead = [:]
    }

    // MARK: REST plumbing

    private func enc(_ s: String) -> String {
        var cs = CharacterSet.urlPathAllowed; cs.remove(charactersIn: "@/")
        return s.addingPercentEncoding(withAllowedCharacters: cs) ?? s
    }
    private func convId(_ a: String, _ b: String) -> String { [a, b].sorted().joined(separator: "__") }

    private func request(_ urlStr: String, method: String = "GET",
                         body: [String: Any]? = nil, queries: [URLQueryItem] = []) async -> (Int, Any?) {
        guard let token = await auth.firestoreToken() else { return (0, nil) }
        guard var comps = URLComponents(string: urlStr) else { return (0, nil) }
        if !queries.isEmpty { comps.queryItems = queries }
        guard let url = comps.url else { return (0, nil) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            // 429 = the plan's daily quota is spent; everything is refused until it resets.
            if code == 429 { if serviceError == nil { serviceError = Self.quotaMessage } }
            else if code == 200, serviceError != nil { serviceError = nil }
            return (code, try? JSONSerialization.jsonObject(with: data))
        } catch { return (0, nil) }
    }

    // Firestore typed-value encode/decode
    private func vS(_ s: String) -> [String: Any] { ["stringValue": s] }
    private func vT(_ d: Date) -> [String: Any] { ["timestampValue": Self.iso.string(from: d)] }
    private func vArr(_ a: [String]) -> [String: Any] { ["arrayValue": ["values": a.map { ["stringValue": $0] }]] }
    private func vMap(_ f: [String: Any]) -> [String: Any] { ["mapValue": ["fields": f]] }

    private func dS(_ v: Any?) -> String { ((v as? [String: Any])?["stringValue"] as? String) ?? "" }
    private func dArr(_ v: Any?) -> [String] {
        (((v as? [String: Any])?["arrayValue"] as? [String: Any])?["values"] as? [[String: Any]])?
            .compactMap { $0["stringValue"] as? String } ?? []
    }
    private func dMap(_ v: Any?) -> [String: Any] {
        (((v as? [String: Any])?["mapValue"] as? [String: Any])?["fields"] as? [String: Any]) ?? [:]
    }
    private func dN(_ v: Any?) -> Double {
        guard let d = v as? [String: Any] else { return 0 }
        if let s = d["integerValue"] as? String { return Double(s) ?? 0 }
        if let n = d["integerValue"] as? NSNumber { return n.doubleValue }
        if let n = d["doubleValue"] as? NSNumber { return n.doubleValue }
        return 0
    }
    private func dT(_ v: Any?) -> Double {
        guard let s = (v as? [String: Any])?["timestampValue"] as? String else { return 0 }
        if let d = Self.iso.date(from: s) { return d.timeIntervalSince1970 * 1000 }
        if let d = Self.isoPlain.date(from: s) { return d.timeIntervalSince1970 * 1000 }
        return 0
    }
    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()
    private static let isoPlain = ISO8601DateFormatter()

    // MARK: directory

    private func publishSelf() async {
        guard let a = auth.account, !a.email.isEmpty else { return }
        let fields: [String: Any] = ["fields": [
            "uid": vS(a.uid), "email": vS(a.email), "name": vS(a.name), "photo": vS(a.photo), "at": vT(Date()),
        ]]
        _ = await request("\(base)/directory/\(enc(a.email.lowercased()))", method: "PATCH", body: fields)
    }

    /// Look someone up by their Gmail address. nil = not a UAI user yet.
    func lookup(email raw: String) async -> ChatContact? {
        let email = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let (code, obj) = await request("\(base)/directory/\(enc(email))")
        guard code == 200, let f = (obj as? [String: Any])?["fields"] as? [String: Any] else { return nil }
        return ChatContact(uid: dS(f["uid"]), email: dS(f["email"]), name: dS(f["name"]), photo: dS(f["photo"]))
    }

    // MARK: conversations

    private func ensureConversation(_ other: ChatContact) async {
        guard let me = auth.account else { return }
        let cid = convId(me.uid, other.uid)
        let members: [String: Any] = [
            me.uid: vMap(["email": vS(me.email), "name": vS(me.name), "photo": vS(me.photo)]),
            other.uid: vMap(["email": vS(other.email), "name": vS(other.name), "photo": vS(other.photo)]),
        ]
        let fields: [String: Any] = ["fields": [
            "participants": vArr([me.uid, other.uid].sorted()),
            "members": vMap(members),
            "at": vT(Date()),
        ]]
        _ = await request("\(base)/conversations/\(cid)", method: "PATCH", body: fields, queries: [
            URLQueryItem(name: "updateMask.fieldPaths", value: "participants"),
            URLQueryItem(name: "updateMask.fieldPaths", value: "members"),
            URLQueryItem(name: "updateMask.fieldPaths", value: "at"),
        ])
    }

    func refreshConversations() async {
        guard let me = auth.account, !polling else { return }
        polling = true; lastPoll = Date()
        defer { polling = false }
        let body: [String: Any] = ["structuredQuery": [
            "from": [["collectionId": "conversations"]],
            "where": ["fieldFilter": [
                "field": ["fieldPath": "participants"],
                "op": "ARRAY_CONTAINS",
                "value": ["stringValue": me.uid],
            ]],
        ]]
        let (code, obj) = await request("\(base):runQuery", method: "POST", body: body)
        guard code == 200, let rows = obj as? [[String: Any]] else { return }
        var list: [Conversation] = []
        for row in rows {
            guard let doc = row["document"] as? [String: Any],
                  let name = doc["name"] as? String,
                  let f = doc["fields"] as? [String: Any] else { continue }
            let cid = String(name.split(separator: "/").last ?? "")
            let parts = dArr(f["participants"])
            let members = dMap(f["members"])
            let otherUid = parts.first { $0 != me.uid } ?? ""
            let om = dMap(members[otherUid])
            let other = ChatContact(uid: otherUid, email: dS(om["email"]), name: dS(om["name"]), photo: dS(om["photo"]))
            let last = dMap(f["last"])
            list.append(Conversation(id: cid, participants: parts, other: other,
                                     lastText: dS(last["text"]), lastAt: dT(last["at"]), lastFrom: dS(last["from"]),
                                     otherRead: dN(f["read_" + otherUid])))
        }
        list.sort { $0.lastAt > $1.lastAt }

        for c in list {
            if firstConvLoad { lastSeen[c.id] = max(lastSeen[c.id] ?? 0, c.lastAt); notified[c.id] = c.lastAt; continue }
            // Announce each new message once, not on every poll while it sits unread.
            let incoming = c.lastAt > 0 && c.lastFrom != me.uid && c.lastAt > (notified[c.id] ?? 0)
            notified[c.id] = max(notified[c.id] ?? 0, c.lastAt)
            if incoming {
                let lookingAtIt = (openConvId == c.id) && NSApp.isActive && panelVisible
                if !lookingAtIt {
                    Notifier.shared.announce(title: c.other.displayName, body: c.lastText.isEmpty ? "Sent an attachment" : c.lastText)
                }
            }
        }
        conversations = list
        firstConvLoad = false

        // Only a change in a conversation's last message triggers a thread read.
        var openChanged = false
        for c in list {
            guard let was = syncedAt[c.id] else { syncedAt[c.id] = c.lastAt; continue }
            if c.lastAt != was { syncedAt[c.id] = c.lastAt; bump(); if c.id == openConvId { openChanged = true } }
        }
        if openChanged { await refreshMessages() }
        else if let cid = openConvId, lookingAtThread { markSeen(cid); await sendReceiptIfLooking() }
        recomputeUnread()
    }

    // MARK: open thread

    func open(_ c: Conversation) async { await open(contact: c.other) }

    func open(contact: ChatContact) async {
        guard let me = auth.account else { return }
        let cid = convId(me.uid, contact.uid)
        openOther = contact
        openConvId = cid
        messages = threadCache[cid] ?? []
        bump()
        await ensureConversation(contact)
        await refreshMessages()
        if let cid = openConvId { markSeen(cid) }
    }

    func closeThread() {
        openConvId = nil; openOther = nil; messages = []
    }

    /// The newest `limit` messages, oldest first; nil when the read failed.
    /// Text fields only: attachment bytes are fetched once per message and cached.
    private func fetchMessages(cid: String, limit: Int) async -> [ChatMessage]? {
        var queries = [URLQueryItem(name: "orderBy", value: "at desc"), URLQueryItem(name: "pageSize", value: String(limit))]
        for f in ["from", "text", "at", "att.name", "att.type"] { queries.append(URLQueryItem(name: "mask.fieldPaths", value: f)) }
        let (code, obj) = await request("\(base)/conversations/\(cid)/messages", queries: queries)
        guard code == 200, let o = obj as? [String: Any] else { return nil }
        let docs = (o["documents"] as? [[String: Any]]) ?? []
        var msgs: [ChatMessage] = []
        for d in docs {
            guard let name = d["name"] as? String, let f = d["fields"] as? [String: Any] else { continue }
            let att = dMap(f["att"])
            msgs.append(ChatMessage(id: String(name.split(separator: "/").last ?? ""),
                                    from: dS(f["from"]), text: dS(f["text"]), at: dT(f["at"]),
                                    attName: dS(att["name"]), attType: dS(att["type"])))
        }
        return msgs.reversed()
    }

    /// Bring the open thread up to date. The first read loads the newest
    /// `threadFull` messages; later ones fetch just the newest `threadTail` and
    /// merge them in. A failed read leaves what is on screen alone.
    func refreshMessages() async {
        guard let cid = openConvId else { return }
        let known = threadCache[cid] ?? []
        var full = known.isEmpty
        guard var got = await fetchMessages(cid: cid, limit: full ? Self.threadFull : Self.threadTail) else { return }
        if !full {
            let ids = Set(known.map(\.id))
            if got.count >= Self.threadTail, !got.contains(where: { ids.contains($0.id) }) {
                // Everything fetched is new: more arrived than one tail holds. Start over.
                guard let all = await fetchMessages(cid: cid, limit: Self.threadFull) else { return }
                got = all; full = true
            }
        }
        var merged = got
        if !full {
            var byId: [String: ChatMessage] = [:]
            for m in known { byId[m.id] = m }
            for m in got { byId[m.id] = m }
            merged = byId.values.sorted { $0.at != $1.at ? $0.at < $1.at : $0.id < $1.id }
        }
        threadCache[cid] = merged
        guard cid == openConvId else { return }
        if merged != messages { messages = merged }
        for m in merged where m.hasAttachment && attData[m.id] == nil { await loadAttachment(cid: cid, id: m.id) }
        if let last = merged.last?.at, lookingAtThread { lastSeen[cid] = max(lastSeen[cid] ?? 0, last) }
        recomputeUnread()
        await sendReceiptIfLooking()
    }

    private var lookingAtThread: Bool { openConvId != nil && NSApp.isActive && panelVisible }

    private func loadAttachment(cid: String, id: String) async {
        let (code, obj) = await request("\(base)/conversations/\(cid)/messages/\(id)",
                                        queries: [URLQueryItem(name: "mask.fieldPaths", value: "att.data")])
        guard code == 200, let f = (obj as? [String: Any])?["fields"] as? [String: Any] else { return }
        let url = dS(dMap(f["att"])["data"])
        attData[id] = url
        if let data = Self.bytes(ofDataURL: url), let img = NSImage(data: data) { images[id] = img }
        objectWillChange.send()
    }

    static func bytes(ofDataURL s: String) -> Data? {
        guard let comma = s.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(s[s.index(after: comma)...]))
    }
    func image(for m: ChatMessage) -> NSImage? { images[m.id] }
    func fileData(for m: ChatMessage) -> Data? { attData[m.id].flatMap(Self.bytes(ofDataURL:)) }

    /// Tell the other person how far I've read — only while I'm really looking.
    func sendReceiptIfLooking() async {
        guard lookingAtThread, let cid = openConvId, let me = auth.account else { return }
        let newest = messages.filter { $0.from != me.uid }.map(\.at).max() ?? 0
        guard newest > (sentRead[cid] ?? 0) else { return }
        sentRead[cid] = newest
        let field = "read_" + me.uid
        _ = await request("\(base)/conversations/\(cid)", method: "PATCH",
                          body: ["fields": [field: ["integerValue": String(Int64(newest))]]],
                          queries: [URLQueryItem(name: "updateMask.fieldPaths", value: field)])
    }

    @discardableResult
    func send(_ text: String, attachment: ChatAttachment? = nil) async -> Bool {
        guard let me = auth.account, let cid = openConvId else { return false }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || attachment != nil else { return false }
        bump()
        let now = Date()
        var fields: [String: Any] = ["from": vS(me.uid), "text": vS(t), "at": vT(now)]
        if let a = attachment {
            fields["att"] = vMap(["name": vS(a.name), "type": vS(a.type), "data": vS(a.dataURL)])
        }
        let (code, _) = await request("\(base)/conversations/\(cid)/messages", method: "POST", body: ["fields": fields])
        guard code == 200 else { return false }
        let lastFields: [String: Any] = ["fields": [
            "last": vMap(["text": vS(t.isEmpty ? "📎 Attachment" : t), "from": vS(me.uid), "at": vT(now)]),
            "at": vT(now),
        ]]
        _ = await request("\(base)/conversations/\(cid)", method: "PATCH", body: lastFields, queries: [
            URLQueryItem(name: "updateMask.fieldPaths", value: "last"),
            URLQueryItem(name: "updateMask.fieldPaths", value: "at"),
        ])
        await refreshMessages()
        markSeen(cid)
        return true
    }

    /// The time the other person has read up to in the open thread.
    var otherReadAt: Double { conversations.first { $0.id == openConvId }?.otherRead ?? 0 }

    // MARK: unread

    func markSeen(_ cid: String) {
        if let c = conversations.first(where: { $0.id == cid }) {
            lastSeen[cid] = max(lastSeen[cid] ?? 0, c.lastAt)
        }
        if cid == openConvId, let last = messages.last?.at { lastSeen[cid] = max(lastSeen[cid] ?? 0, last) }
        recomputeUnread()
    }
    func isUnread(_ c: Conversation) -> Bool {
        c.lastAt > 0 && c.lastFrom != auth.account?.uid && c.lastAt > (lastSeen[c.id] ?? 0)
    }
    private func recomputeUnread() {
        unread = conversations.filter { isUnread($0) }.count
    }
}
