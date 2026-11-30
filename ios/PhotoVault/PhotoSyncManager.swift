import Foundation
import Network
import Photos
import UniformTypeIdentifiers

@MainActor
final class PhotoSyncManager: NSObject, ObservableObject {
    private static let acceptedMediaTypes: Set<String> = [
        "image/avif",
        "image/heic",
        "image/heif",
        "image/jpeg",
        "image/png",
        "image/webp",
        "video/mp4",
        "video/quicktime",
        "video/x-m4v",
    ]

    @Published private(set) var status = "Enter your Mac’s address and access token to connect."
    @Published private(set) var uploadedCount = 0
    @Published private(set) var isWiFiAvailable = false
    @Published private(set) var isSyncing = false

    static var backgroundSessionCompletionHandler: (() -> Void)?

    private let preferences = UserDefaults.standard
    private let uploadedKey = "uploaded-photo-resource-identifiers"
    private let taskMapKey = "photo-vault-background-tasks"
    private let sessionIdentifier = "com.homephotovault.ios.uploads"
    private let monitor = NWPathMonitor(requiredInterfaceType: .wifi)
    private let monitorQueue = DispatchQueue(label: "com.homephotovault.ios.network-monitor")
    private var session: URLSession!
    private var scanInProgress = false
    private var syncRequested = false
    private var observingPhotoLibrary = false

    override init() {
        super.init()
        let configuration = URLSessionConfiguration.background(withIdentifier: sessionIdentifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        configuration.waitsForConnectivity = true
        configuration.allowsCellularAccess = false
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)

        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let self else { return }
                let wasAvailable = self.isWiFiAvailable
                self.isWiFiAvailable = path.status == .satisfied
                if self.isWiFiAvailable && !wasAvailable {
                    await self.syncIfNeeded()
                }
            }
        }
        monitor.start(queue: monitorQueue)
        session.getAllTasks { [weak self] tasks in
            Task { @MainActor in
                guard let self else { return }
                if !tasks.isEmpty {
                    self.status = "\(tasks.count) photo upload\(tasks.count == 1 ? "" : "s") continuing in the background."
                }
            }
        }
        uploadedCount = (preferences.stringArray(forKey: uploadedKey) ?? []).count
    }

    func syncIfNeeded() async {
        guard !scanInProgress else {
            syncRequested = true
            return
        }
        guard isWiFiAvailable else {
            status = "Waiting for Wi-Fi. Cellular uploads are disabled."
            return
        }
        guard let server = validatedServerURL(), !KeychainStore.readToken().isEmpty else {
            status = "Add your Mac’s server address and access token first."
            return
        }
        guard await requestPhotoAccess() else { return }

        scanInProgress = true
        isSyncing = true
        status = "Checking your photo library…"
        defer {
            scanInProgress = false
            isSyncing = false
            if syncRequested {
                syncRequested = false
                Task { await syncIfNeeded() }
            }
        }

        let currentTasks = await allSessionTasks()
        let availableSlots = max(0, 3 - currentTasks.count)
        guard availableSlots > 0 else {
            status = "Backing up over Wi-Fi…"
            return
        }
        let inFlightIdentifiers = Set(currentTasks.compactMap(\.taskDescription))
        let uploadedIdentifiers = Set(preferences.stringArray(forKey: uploadedKey) ?? [])
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let assets = PHAsset.fetchAssets(with: options)
        let maximumQueuedUploads = availableSlots
        var queuedUploads = 0
        var skippedResources = 0
        var preparationFailures = 0

        for assetIndex in 0..<assets.count {
            guard queuedUploads < maximumQueuedUploads else { break }
            let asset = assets.object(at: assetIndex)
            for resource in uploadableResources(for: asset) {
                guard queuedUploads < maximumQueuedUploads else { break }
                let identifier = resourceIdentifier(asset: asset, resource: resource)
                guard !uploadedIdentifiers.contains(identifier),
                      !inFlightIdentifiers.contains(identifier) else { continue }
                guard let mediaType = preferredMIMEType(for: resource) else {
                    skippedResources += 1
                    continue
                }
                do {
                    try await enqueue(resource, asset: asset, identifier: identifier, mediaType: mediaType, server: server)
                    queuedUploads += 1
                } catch {
                    preparationFailures += 1
                }
            }
        }

        if queuedUploads > 0 {
            status = "Queued \(queuedUploads) photo upload\(queuedUploads == 1 ? "" : "s") over Wi-Fi."
        } else if !currentTasks.isEmpty {
            status = "Continuing \(currentTasks.count) photo upload\(currentTasks.count == 1 ? "" : "s") in the background."
        } else if preparationFailures > 0 {
            status = "Could not prepare \(preparationFailures) item\(preparationFailures == 1 ? "" : "s"); they can be retried later."
        } else if skippedResources > 0 {
            status = "Nothing new to upload. \(skippedResources) unsupported item\(skippedResources == 1 ? "" : "s") skipped."
        } else {
            status = "Your library is up to date."
        }
    }

    private func requestPhotoAccess() async -> Bool {
        let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        let authorization: PHAuthorizationStatus
        if current == .notDetermined {
            authorization = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        } else {
            authorization = current
        }
        guard authorization == .authorized || authorization == .limited else {
            status = "Allow photo-library access in Settings to back up your photos."
            return false
        }
        if !observingPhotoLibrary {
            PHPhotoLibrary.shared().register(self)
            observingPhotoLibrary = true
        }
        if authorization == .limited {
            status = "Photo access is limited. Select more photos in Settings or allow full access."
        }
        return true
    }

    private func validatedServerURL() -> URL? {
        guard let rawValue = preferences.string(forKey: "server-url"),
              let components = URLComponents(string: rawValue.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = components.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              components.host != nil else {
            return nil
        }
        return components.url
    }

    private func uploadableResources(for asset: PHAsset) -> [PHAssetResource] {
        let resources = PHAssetResource.assetResources(for: asset)
        if asset.mediaType == .video {
            if let video = resources.first(where: { $0.type == .video }) {
                return [video]
            }
            return resources.filter { $0.type == .fullSizeVideo }
        }

        guard asset.mediaType == .image else { return [] }
        var selected = resources.filter { $0.type == .photo }
        if selected.isEmpty, let fullSizePhoto = resources.first(where: { $0.type == .fullSizePhoto }) {
            selected = [fullSizePhoto]
        }
        selected += resources.filter { $0.type == .pairedVideo }
        return selected
    }

    private func preferredMIMEType(for resource: PHAssetResource) -> String? {
        guard let type = UTType(resource.uniformTypeIdentifier),
              let mime = type.preferredMIMEType?.lowercased(),
              Self.acceptedMediaTypes.contains(mime) else {
            return nil
        }
        return mime
    }

    private func resourceIdentifier(asset: PHAsset, resource: PHAssetResource) -> String {
        "\(asset.localIdentifier)|\(resource.type.rawValue)|\(resource.originalFilename)"
    }

    private func enqueue(
        _ resource: PHAssetResource,
        asset: PHAsset,
        identifier: String,
        mediaType: String,
        server: URL
    ) async throws {
        let stagingURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("PhotoVault-\(UUID().uuidString)")
        try await write(resource: resource, to: stagingURL)
        let fileSize = try stagingURL.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard fileSize > 0, fileSize <= 500 * 1024 * 1024 else {
            try? FileManager.default.removeItem(at: stagingURL)
            throw SyncError.fileTooLarge
        }

        let uploadURL = server.appending(path: "api/upload")
        var request = URLRequest(url: uploadURL)
        request.httpMethod = "POST"
        request.setValue("Bearer \(KeychainStore.readToken())", forHTTPHeaderField: "Authorization")
        request.setValue(mediaType, forHTTPHeaderField: "Content-Type")
        request.setValue(encodeHeader(resource.originalFilename), forHTTPHeaderField: "X-Photo-Filename")
        let creationDate = asset.creationDate ?? Date()
        request.setValue(ISO8601DateFormatter().string(from: creationDate), forHTTPHeaderField: "X-Photo-Taken-At")

        let task = session.uploadTask(with: request, fromFile: stagingURL)
        task.taskDescription = identifier
        var taskMap = preferences.dictionary(forKey: taskMapKey) as? [String: String] ?? [:]
        taskMap[String(task.taskIdentifier)] = stagingURL.path
        preferences.set(taskMap, forKey: taskMapKey)
        task.resume()
    }

    private func write(resource: PHAssetResource, to url: URL) async throws {
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHAssetResourceManager.default().writeData(for: resource, toFile: url, options: options) { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }

    private func allSessionTasks() async -> [URLSessionTask] {
        await withCheckedContinuation { continuation in
            session.getAllTasks { continuation.resume(returning: $0) }
        }
    }

    private func encodeHeader(_ value: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "photo"
    }

    private func completeBackgroundEvents() {
        guard let completion = Self.backgroundSessionCompletionHandler else { return }
        Self.backgroundSessionCompletionHandler = nil
        completion()
    }
}

extension PhotoSyncManager: URLSessionTaskDelegate {
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let statusCode = (task.response as? HTTPURLResponse)?.statusCode
        let identifier = task.taskDescription
        Task { @MainActor in
            var taskMap = self.preferences.dictionary(forKey: self.taskMapKey) as? [String: String] ?? [:]
            if let path = taskMap.removeValue(forKey: String(task.taskIdentifier)) {
                try? FileManager.default.removeItem(atPath: path)
                self.preferences.set(taskMap, forKey: self.taskMapKey)
            }
            if let identifier, error == nil, let statusCode, (200..<300).contains(statusCode) {
                var uploaded = Set(self.preferences.stringArray(forKey: self.uploadedKey) ?? [])
                uploaded.insert(identifier)
                self.preferences.set(Array(uploaded), forKey: self.uploadedKey)
                self.uploadedCount = uploaded.count
                self.status = "Backed up \(uploaded.count) photo item\(uploaded.count == 1 ? "" : "s")."
                await self.syncIfNeeded()
            } else if let error {
                self.status = "Upload failed; it will retry on a future background check. \(error.localizedDescription)"
            } else if statusCode == 401 {
                self.status = "The access token was rejected. Check your connection settings."
            } else {
                self.status = "The server rejected an upload (HTTP \(statusCode ?? 0))."
            }
        }
    }
}

extension PhotoSyncManager: URLSessionDelegate {
    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Task { @MainActor in
            self.completeBackgroundEvents()
        }
    }
}

extension PhotoSyncManager: PHPhotoLibraryChangeObserver {
    nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor in
            guard self.isWiFiAvailable else { return }
            await self.syncIfNeeded()
        }
    }
}

private enum SyncError: LocalizedError {
    case fileTooLarge

    var errorDescription: String? {
        "The original is empty or larger than the server's 500 MiB upload limit."
    }
}
