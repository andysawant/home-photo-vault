import SwiftUI

struct LibraryView: View {
    @ObservedObject var syncManager: PhotoSyncManager
    @AppStorage("server-url") private var serverURL = "http://macbook.local:8787"
    @State private var token = KeychainStore.readToken()
    @State private var connectionMessage = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Mac server URL", text: $serverURL)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        .autocorrectionDisabled()
                    SecureField("Access token", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Save and connect") {
                        saveSettings()
                    }
                    .disabled(serverURL.isEmpty || token.isEmpty)
                    if !connectionMessage.isEmpty {
                        Text(connectionMessage)
                            .font(.footnote)
                            .foregroundStyle(connectionMessage.hasPrefix("Connected") ? .green : .secondary)
                    }
                } header: {
                    Text("Your Mac")
                } footer: {
                    Text("Use the Mac’s local address, such as http://macbook.local:8787, and the token in ~/Pictures/PhotoVault/access-token.txt.")
                }

                Section {
                    LabeledContent("Wi-Fi", value: syncManager.isWiFiAvailable ? "Connected" : "Waiting")
                    LabeledContent("Backup", value: syncManager.status)
                    Button {
                        Task { await syncManager.syncIfNeeded() }
                    } label: {
                        if syncManager.isSyncing {
                            ProgressView("Checking photos…")
                        } else {
                            Label("Back up now", systemImage: "arrow.up.icloud")
                        }
                    }
                    .disabled(syncManager.isSyncing)
                } header: {
                    Text("Automatic backup")
                } footer: {
                    Text("Uploads run only over Wi-Fi. iOS controls when background work runs, so a backup may not start immediately when you get home. Keep the app allowed to access your full photo library.")
                }
            }
            .navigationTitle("Photo Vault")
        }
        .task {
            if !token.isEmpty {
                await connect()
            }
        }
    }

    private func saveSettings() {
        serverURL = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            try KeychainStore.saveToken(token.trimmingCharacters(in: .whitespacesAndNewlines))
            token = token.trimmingCharacters(in: .whitespacesAndNewlines)
            Task { await connect() }
        } catch {
            connectionMessage = error.localizedDescription
        }
    }

    @MainActor
    private func connect() async {
        guard let url = URL(string: serverURL), let host = url.host else {
            connectionMessage = "Enter a valid server URL."
            return
        }
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.path = "/api/photos"
        guard let endpoint = components?.url else {
            connectionMessage = "Enter a valid server URL."
            return
        }
        var request = URLRequest(url: endpoint)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 10
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            guard let response = response as? HTTPURLResponse else {
                connectionMessage = "The server returned an invalid response."
                return
            }
            switch response.statusCode {
            case 200:
                connectionMessage = "Connected to \(host)."
                await syncManager.syncIfNeeded()
            case 401:
                connectionMessage = "Token not accepted. Check the token and try again."
            default:
                connectionMessage = "Server returned HTTP \(response.statusCode)."
            }
        } catch {
            connectionMessage = "Could not reach the Mac: \(error.localizedDescription)"
        }
    }
}
