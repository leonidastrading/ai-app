import SwiftUI

/// Messages sheet — iMessage-style 1:1 chat with other UAI users. Left: add by
/// Gmail + conversation list. Right: the open thread + composer.
struct MessagesView: View {
    @EnvironmentObject private var messaging: Messaging
    @EnvironmentObject private var auth: AuthStore
    @Environment(\.dismiss) private var dismiss

    @State private var addEmail = ""
    @State private var addError: String?
    @State private var adding = false
    @State private var draft = ""

    var body: some View {
        HStack(spacing: 0) {
            sidebar.frame(width: 260)
            Divider()
            thread.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: 780, height: 540)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    // MARK: sidebar

    private var sidebar: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Messages").font(.headline)
                Spacer()
                Button("Done") { dismiss() }
            }
            .padding(12)

            HStack(spacing: 6) {
                TextField("Add by Gmail address…", text: $addEmail)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(addByEmail)
                Button(action: addByEmail) {
                    if adding { ProgressView().controlSize(.small) } else { Image(systemName: "plus") }
                }
                .disabled(adding || addEmail.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .padding(.horizontal, 12)

            if let addError {
                Text(addError).font(.caption).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12).padding(.top, 4)
            }

            if messaging.conversations.isEmpty {
                Spacer()
                Text("No conversations yet.\nAdd someone by their Gmail address.")
                    .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    .padding()
                Spacer()
            } else {
                List(messaging.conversations) { c in
                    Button { Task { await messaging.open(c) } } label: { convRow(c) }
                        .buttonStyle(.plain)
                        .listRowBackground(messaging.openConvId == c.id ? Color.gray.opacity(0.18) : Color.clear)
                }
                .listStyle(.plain)
            }
        }
    }

    private func convRow(_ c: Conversation) -> some View {
        HStack(spacing: 10) {
            avatar(c.other, size: 32)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 5) {
                    Text(c.other.displayName).fontWeight(.medium).lineLimit(1)
                    if messaging.isUnread(c) { Circle().fill(Color.accentColor).frame(width: 7, height: 7) }
                }
                Text(c.lastText).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }

    // MARK: thread

    private var thread: some View {
        VStack(spacing: 0) {
            if let other = messaging.openOther {
                HStack(spacing: 10) {
                    avatar(other, size: 28)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(other.displayName).fontWeight(.semibold)
                        if !other.email.isEmpty { Text(other.email).font(.caption2).foregroundStyle(.secondary) }
                    }
                    Spacer()
                }
                .padding(12)
                Divider()

                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 6) {
                            ForEach(messaging.messages) { m in bubble(m).id(m.id) }
                        }
                        .padding(14)
                    }
                    .onChange(of: messaging.messages) { msgs in
                        if let last = msgs.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                    }
                }

                Divider()
                HStack(spacing: 8) {
                    TextField("Message…", text: $draft, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .lineLimit(1...5)
                        .onSubmit(sendDraft)
                    Button("Send", action: sendDraft)
                        .buttonStyle(.borderedProminent)
                        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(12)
            } else {
                Spacer()
                Text("Pick a conversation, or add someone by their Gmail address.")
                    .foregroundStyle(.secondary)
                Spacer()
            }
        }
    }

    private func bubble(_ m: ChatMessage) -> some View {
        let mine = m.from == auth.account?.uid
        return HStack {
            if mine { Spacer(minLength: 40) }
            Text(m.text)
                .textSelection(.enabled)
                .padding(.horizontal, 11).padding(.vertical, 7)
                .background(mine ? Color.accentColor : Color.gray.opacity(0.22))
                .foregroundStyle(mine ? Color.white : Color.primary)
                .clipShape(RoundedRectangle(cornerRadius: 14))
            if !mine { Spacer(minLength: 40) }
        }
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }

    // MARK: helpers

    private func avatar(_ c: ChatContact, size: CGFloat) -> some View {
        Group {
            if let url = URL(string: c.photo), !c.photo.isEmpty {
                AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { initials(c, size: size) }
            } else {
                initials(c, size: size)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }

    private func initials(_ c: ChatContact, size: CGFloat) -> some View {
        ZStack {
            Circle().fill(Color.purple.opacity(0.6))
            Text(String(c.displayName.prefix(1)).uppercased())
                .font(.system(size: size * 0.45, weight: .semibold)).foregroundStyle(.white)
        }
    }

    private func addByEmail() {
        let email = addEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        addError = nil
        guard email.contains("@") else { addError = "Enter a Gmail address."; return }
        if email == auth.account?.email.lowercased() { addError = "That's you."; return }
        adding = true
        Task {
            let contact = await messaging.lookup(email: email)
            adding = false
            if let contact, !contact.uid.isEmpty {
                addEmail = ""
                await messaging.open(contact: contact)
            } else {
                addError = "No UAI user with that address yet. They need to sign into UAI once."
            }
        }
    }

    private func sendDraft() {
        let text = draft
        draft = ""
        Task { await messaging.send(text) }
    }
}
