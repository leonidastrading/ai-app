import SwiftUI
import AppKit
import UniformTypeIdentifiers

/// Messages, embedded on the main screen above the prompt: people along the
/// top, the open conversation below in iMessage-style bubbles, and a composer
/// with attachments and emoji.
struct MessagesPanel: View {
    @EnvironmentObject private var messaging: Messaging
    @EnvironmentObject private var auth: AuthStore

    /// In the pop-up window the conversation stretches with the window; on the
    /// home page it keeps a fixed height.
    var fills = false

    @State private var addEmail = ""
    @State private var error: String?
    @State private var adding = false
    @State private var draft = ""
    @State private var pending: ChatAttachment?
    @State private var dropTargeted = false
    @FocusState private var composing: Bool

    private static let blue = Color(red: 0.24, green: 0.58, blue: 0.97)
    private static let grey = Color(white: 0.2)

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if let problem = error ?? messaging.serviceError {
                Text(problem).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            if let other = messaging.openOther { conversation(other) }
            else if fills { Spacer(minLength: 0) }
        }
        .padding(14)
        .frame(maxHeight: fills ? .infinity : nil, alignment: .top)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(dropTargeted ? Self.blue : .white.opacity(0.08), lineWidth: dropTargeted ? 2 : 1))
        // Drop a file anywhere on the panel to attach it (no need for the paperclip).
        .onDrop(of: [.fileURL], isTargeted: $dropTargeted) { providers in
            guard messaging.openOther != nil, let p = providers.first else { return false }
            _ = p.loadObject(ofClass: URL.self) { url, _ in
                if let url { DispatchQueue.main.async { attach(url) } }
            }
            return true
        }
        .onAppear { messaging.visiblePanels += 1 }
        .onDisappear { messaging.visiblePanels = max(0, messaging.visiblePanels - 1) }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            if let id = messaging.openConvId { messaging.markSeen(id) }
            Task { await messaging.sendReceiptIfLooking() }
        }
    }

    // MARK: header — people + add

    private var header: some View {
        HStack(spacing: 10) {
            Label("Messages", systemImage: "message.fill").font(.headline)
            if messaging.unread > 0 {
                Text("\(messaging.unread)").font(.caption.bold()).foregroundStyle(.white)
                    .padding(.horizontal, 6).padding(.vertical, 1).background(Theme.pink, in: Capsule())
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(messaging.conversations) { c in
                        Button { Task { await messaging.open(c) } } label: { chip(c) }.buttonStyle(.plain)
                    }
                }
            }
            HStack(spacing: 4) {
                TextField("Add by Gmail…", text: $addEmail)
                    .textFieldStyle(.plain).font(.callout)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(.white.opacity(0.07), in: Capsule())
                    .frame(width: 170)
                    .onSubmit(addByEmail)
                Button(action: addByEmail) {
                    Group { if adding { ProgressView().controlSize(.small) } else { Image(systemName: "plus").font(.body.bold()) } }
                        .frame(width: 26, height: 26).foregroundStyle(.white).background(Self.blue, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(adding || addEmail.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
    }

    private func chip(_ c: Conversation) -> some View {
        let active = messaging.openConvId == c.id
        return HStack(spacing: 6) {
            avatar(c.other, size: 22)
            Text(c.other.displayName.split(separator: " ").first.map(String.init) ?? c.other.displayName).font(.callout).lineLimit(1)
            if messaging.isUnread(c) { Circle().fill(Theme.pink).frame(width: 8, height: 8) }
        }
        .padding(.leading, 4).padding(.trailing, 10).padding(.vertical, 3)
        .background(active ? Self.blue.opacity(0.2) : .clear, in: Capsule())
        .overlay(Capsule().stroke(active ? Self.blue : .white.opacity(0.15)))
        .help(c.other.email)
    }

    // MARK: conversation

    private func conversation(_ other: ChatContact) -> some View {
        VStack(spacing: 8) {
            Divider()
            HStack(spacing: 6) {
                Text(other.displayName).font(.callout.bold())
                Text(other.email).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button { messaging.closeThread(); pending = nil } label: { Image(systemName: "xmark") }
                    .buttonStyle(.plain).foregroundStyle(.secondary).help("Close conversation")
            }
            thread
            if let pending { pendingRow(pending) }
            composer
        }
    }

    private var thread: some View {
        let mine = auth.account?.uid
        let lastMine = messaging.messages.last { $0.from == mine }?.id
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 3) {
                    if messaging.messages.isEmpty {
                        Text("Say hi 👋").foregroundStyle(.secondary).padding(.top, 90)
                    }
                    ForEach(Array(messaging.messages.enumerated()), id: \.element.id) { i, m in
                        if i == 0 || !Calendar.current.isDate(date(m), inSameDayAs: date(messaging.messages[i - 1])) {
                            Text(dayLabel(date(m))).font(.caption2).foregroundStyle(.secondary).padding(.top, 8)
                        }
                        row(m, mine: m.from == mine, receipt: m.id == lastMine).id(m.id)
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
            }
            .frame(minHeight: fills ? 140 : 270, maxHeight: fills ? .infinity : 270)
            .onChange(of: messaging.messages.last?.id) { id in
                if let id { withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(id, anchor: .bottom) } }
            }
            .onAppear { if let id = messaging.messages.last?.id { proxy.scrollTo(id, anchor: .bottom) } }
        }
    }

    private func row(_ m: ChatMessage, mine: Bool, receipt: Bool) -> some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 2) {
            if m.hasAttachment { attachmentView(m, mine: mine) }
            if !m.text.isEmpty {
                Text(Self.linked(m.text))
                    .textSelection(.enabled)
                    .tint(mine ? .white : Self.blue)
                    .font(.system(size: 15))
                    .padding(.vertical, 7)
                    .padding(.leading, mine ? 13 : 19).padding(.trailing, mine ? 19 : 13)
                    .foregroundStyle(mine ? Color.white : Color.primary)
                    .background(mine ? Self.blue : Self.grey, in: BubbleShape(mine: mine))
            }
            Text(timeLabel(date(m)) + (receipt ? " · " + (messaging.otherReadAt >= m.at ? "Read" : "Delivered") : ""))
                .font(.system(size: 10)).foregroundStyle(.secondary)
                .padding(.horizontal, 10)
        }
        .frame(maxWidth: 440, alignment: mine ? .trailing : .leading)
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        .padding(.top, 3)
    }

    @ViewBuilder
    private func attachmentView(_ m: ChatMessage, mine: Bool) -> some View {
        if m.isImage {
            if let img = messaging.image(for: m) {
                Image(nsImage: img).resizable().scaledToFit()
                    .frame(maxWidth: 260, maxHeight: 240)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .onTapGesture { save(m, open: true) }
                    .help("Click to open")
            } else {
                RoundedRectangle(cornerRadius: 14).fill(Self.grey).frame(width: 160, height: 110).overlay(ProgressView())
            }
        } else {
            Button { save(m, open: false) } label: {
                Label(m.attName.isEmpty ? "File" : m.attName, systemImage: "doc.fill")
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .foregroundStyle(mine ? Color.white : Color.primary)
                    .background(mine ? Self.blue : Self.grey, in: RoundedRectangle(cornerRadius: 14))
            }
            .buttonStyle(.plain).help("Save to Downloads")
        }
    }

    private func pendingRow(_ a: ChatAttachment) -> some View {
        HStack(spacing: 8) {
            if a.type.hasPrefix("image/"), let d = Messaging.bytes(ofDataURL: a.dataURL), let img = NSImage(data: d) {
                Image(nsImage: img).resizable().scaledToFit().frame(height: 54).clipShape(RoundedRectangle(cornerRadius: 8))
            } else {
                Label(a.name, systemImage: "doc.fill").font(.callout)
            }
            Button { pending = nil } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain).foregroundStyle(.secondary)
            Spacer()
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            Button(action: pickFile) { Image(systemName: "paperclip").font(.system(size: 16, weight: .semibold)) }
                .buttonStyle(.plain).foregroundStyle(.secondary).help("Attach a photo or file")
            Button { composing = true; DispatchQueue.main.async { NSApp.orderFrontCharacterPalette(nil) } } label: {
                Image(systemName: "face.smiling").font(.system(size: 16, weight: .semibold))
            }
            .buttonStyle(.plain).foregroundStyle(.secondary).help("Emoji")
            TextField("Message", text: $draft, axis: .vertical)
                .textFieldStyle(.plain).lineLimit(1...5).focused($composing)
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 16))
                .onSubmit(sendDraft)
            Button(action: sendDraft) {
                Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 26, height: 26).background(canSend ? Self.blue : Color.gray.opacity(0.4), in: Circle())
            }
            .buttonStyle(.plain).disabled(!canSend)
        }
        .padding(.bottom, 2)
    }

    private var canSend: Bool { pending != nil || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    // MARK: actions

    private func addByEmail() {
        let email = addEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        error = nil
        guard email.contains("@") else { error = "Enter a Gmail address."; return }
        if email == auth.account?.email.lowercased() { error = "That's you."; return }
        adding = true
        Task {
            let contact = await messaging.lookup(email: email)
            adding = false
            if let contact, !contact.uid.isEmpty {
                addEmail = ""
                await messaging.open(contact: contact)
                composing = true
            } else {
                error = "No UAI user with that address yet. They need to open the latest UAI once while signed in."
            }
        }
    }

    private func sendDraft() {
        guard canSend else { return }
        let text = draft, att = pending
        draft = ""; pending = nil; error = nil
        Task {
            if !(await messaging.send(text, attachment: att)) {
                draft = text; pending = att
                error = messaging.serviceError == nil ? "Message didn't send. Try again." : nil
            }
        }
    }

    private func pickFile() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        attach(url)
    }

    private func attach(_ url: URL) {
        guard let data = try? Data(contentsOf: url) else { error = "Couldn't read that file."; return }
        error = nil
        let type = UTType(filenameExtension: url.pathExtension)
        if type?.conforms(to: .image) == true, let img = NSImage(data: data), let jpeg = Self.shrunkJPEG(img) {
            pending = ChatAttachment(name: url.deletingPathExtension().lastPathComponent + ".jpg", type: "image/jpeg",
                                     dataURL: "data:image/jpeg;base64," + jpeg.base64EncodedString())
        } else if data.count <= Messaging.maxFileBytes {
            let mime = type?.preferredMIMEType ?? "application/octet-stream"
            pending = ChatAttachment(name: url.lastPathComponent, type: mime,
                                     dataURL: "data:\(mime);base64," + data.base64EncodedString())
        } else {
            error = "That file is too large to send (limit \(Messaging.maxFileBytes / 1000) KB). Photos are resized automatically."
        }
    }

    /// Re-encodes a photo small enough to travel inside a message.
    private static func shrunkJPEG(_ image: NSImage) -> Data? {
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        var side: CGFloat = 1400, quality: CGFloat = 0.82
        let limit = Messaging.maxDataURL * 3 / 4 - 1000
        for _ in 0..<7 {
            let k = min(1, side / CGFloat(max(cg.width, cg.height)))
            let w = max(1, Int(CGFloat(cg.width) * k)), h = max(1, Int(CGFloat(cg.height) * k))
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            ctx.interpolationQuality = .high
            ctx.setFillColor(NSColor.white.cgColor); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            if let out = ctx.makeImage(),
               let data = NSBitmapImageRep(cgImage: out).representation(using: .jpeg, properties: [.compressionFactor: quality]),
               data.count <= limit { return data }
            side *= 0.75; quality = max(0.5, quality - 0.07)
        }
        return nil
    }

    private func save(_ m: ChatMessage, open: Bool) {
        guard let data = messaging.fileData(for: m) else { return }
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        let name = m.attName.isEmpty ? "attachment" : m.attName.replacingOccurrences(of: "/", with: "_")
        let dest = Paths.uniqueFile(named: name, in: folder)
        guard (try? data.write(to: dest)) != nil else { return }
        if open { NSWorkspace.shared.open(dest) } else { NSWorkspace.shared.activateFileViewerSelecting([dest]) }
    }

    // MARK: formatting

    private func date(_ m: ChatMessage) -> Date { Date(timeIntervalSince1970: m.at / 1000) }
    private func timeLabel(_ d: Date) -> String { d.formatted(date: .omitted, time: .shortened) }
    private func dayLabel(_ d: Date) -> String {
        if Calendar.current.isDateInToday(d) { return "Today" }
        if Calendar.current.isDateInYesterday(d) { return "Yesterday" }
        return d.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }

    /// Plain text with URLs turned into links (they open in the default browser).
    private static func linked(_ text: String) -> AttributedString {
        var out = AttributedString(text)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return out }
        for match in detector.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let url = match.url, let r = Range(match.range, in: text),
                  let lo = AttributedString.Index(r.lowerBound, within: out),
                  let hi = AttributedString.Index(r.upperBound, within: out) else { continue }
            out[lo..<hi].link = url
            out[lo..<hi].underlineStyle = .single
        }
        return out
    }

    private func avatar(_ c: ChatContact, size: CGFloat) -> some View {
        Group {
            if !c.photo.isEmpty, let url = URL(string: c.photo) {
                AsyncImage(url: url) { $0.resizable().scaledToFill() } placeholder: { initials(c, size: size) }
            } else { initials(c, size: size) }
        }
        .frame(width: size, height: size).clipShape(Circle())
    }

    private func initials(_ c: ChatContact, size: CGFloat) -> some View {
        ZStack {
            Circle().fill(Color.purple.opacity(0.6))
            Text(String(c.displayName.prefix(1)).uppercased()).font(.system(size: size * 0.45, weight: .semibold)).foregroundStyle(.white)
        }
    }
}

/// The same panel in its own resizable pop-up window, opened from the toolbar's
/// Messages button on any screen.
struct MessagesWindow: View {
    var body: some View {
        MessagesPanel(fills: true)
            .padding(12)
            .frame(minWidth: 440, maxWidth: .infinity, minHeight: 380, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor))
    }
}

/// A rounded chat bubble with a small tail on the sender's side.
private struct BubbleShape: Shape {
    let mine: Bool

    func path(in rect: CGRect) -> Path {
        let tail: CGFloat = 6
        let body = CGRect(x: rect.minX + (mine ? 0 : tail), y: rect.minY, width: rect.width - tail, height: rect.height)
        var p = Path(roundedRect: body, cornerRadius: min(17, body.height / 2))
        var t = Path()
        if mine {
            t.move(to: CGPoint(x: body.maxX - 5, y: body.maxY - 15))
            t.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.maxY), control: CGPoint(x: body.maxX, y: body.maxY - 2))
            t.addQuadCurve(to: CGPoint(x: body.maxX - 14, y: body.maxY - 3), control: CGPoint(x: body.maxX - 5, y: body.maxY))
        } else {
            t.move(to: CGPoint(x: body.minX + 5, y: body.maxY - 15))
            t.addQuadCurve(to: CGPoint(x: rect.minX, y: rect.maxY), control: CGPoint(x: body.minX, y: body.maxY - 2))
            t.addQuadCurve(to: CGPoint(x: body.minX + 14, y: body.maxY - 3), control: CGPoint(x: body.minX + 5, y: body.maxY))
        }
        t.closeSubpath()
        p.addPath(t)
        return p
    }
}
