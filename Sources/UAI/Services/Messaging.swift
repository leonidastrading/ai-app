import Foundation
import AppKit

// UAI Messages — iMessage-style 1:1 chat between UAI users, over the same
// Firestore the rest of the app uses. Mirrors the web data model exactly so a
// message sent on any platform reaches the others:
//   directory/{emailLower}            { uid, email, name, photo, at }
//   conversations/{convId}            { participants:[uidA,uidB], members:{uid:{...}}, last:{text,at,from}, at }
//   conversations/{convId}/messages/* { from, text, at }
// convId = the two uids sorted and joined with "__". Real-time is approximated
// by polling (WKWebView/REST has no live listener): the conversation list every
// ~8s, and the open thread every ~3s.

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
    private var msgTimer: Timer?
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
        convTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refreshConversations() }
        }
    }

    func stop() {
        convTimer?.invalidate(); convTimer = nil
        msgTimer?.invalidate(); msgTimer = nil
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
        guard let me = auth.account else { return }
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
            if firstConvLoad { lastSeen[c.id] = max(lastSeen[c.id] ?? 0, c.lastAt); continue }
            let incoming = c.lastAt > 0 && c.lastFrom != me.uid && c.lastAt > (lastSeen[c.id] ?? 0)
            if incoming {
                let lookingAtIt = (openConvId == c.id) && NSApp.isActive && panelVisible
                if !lookingAtIt {
                    Notifier.shared.announce(title: c.other.displayName, body: c.lastText.isEmpty ? "Sent an attachment" : c.lastText)
                }
            }
        }
        conversations = list
        firstConvLoad = false
        recomputeUnread()
    }

    // MARK: open thread

    func open(_ c: Conversation) async { await open(contact: c.other) }

    func open(contact: ChatContact) async {
        guard let me = auth.account else { return }
        openOther = contact
        openConvId = convId(me.uid, contact.uid)
        messages = []
        await ensureConversation(contact)
        await refreshMessages()
        if let cid = openConvId { markSeen(cid) }
        msgTimer?.invalidate()
        msgTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refreshMessages() }
        }
    }

    func closeThread() {
        msgTimer?.invalidate(); msgTimer = nil
        openConvId = nil; openOther = nil; messages = []
    }

    func refreshMessages() async {
        guard let cid = openConvId else { return }
        // Text fields only: attachment bytes are fetched once per message and
        // cached, so polling stays light even in a thread full of photos.
        var queries = [URLQueryItem(name: "orderBy", value: "at"), URLQueryItem(name: "pageSize", value: "300")]
        for f in ["from", "text", "at", "att.name", "att.type"] { queries.append(URLQueryItem(name: "mask.fieldPaths", value: f)) }
        let (code, obj) = await request("\(base)/conversations/\(cid)/messages", queries: queries)
        guard code == 200, let o = obj as? [String: Any], cid == openConvId else { return }
        let docs = (o["documents"] as? [[String: Any]]) ?? []
        var msgs: [ChatMessage] = []
        for d in docs {
            guard let name = d["name"] as? String, let f = d["fields"] as? [String: Any] else { continue }
            let att = dMap(f["att"])
            msgs.append(ChatMessage(id: String(name.split(separator: "/").last ?? ""),
                                    from: dS(f["from"]), text: dS(f["text"]), at: dT(f["at"]),
                                    attName: dS(att["name"]), attType: dS(att["type"])))
        }
        if msgs != messages { messages = msgs }
        for m in msgs where m.hasAttachment && attData[m.id] == nil { await loadAttachment(cid: cid, id: m.id) }
        if let last = msgs.last?.at, lookingAtThread { lastSeen[cid] = max(lastSeen[cid] ?? 0, last) }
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
