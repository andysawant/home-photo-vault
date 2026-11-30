import BackgroundTasks
import SwiftUI
import UIKit

@main
struct PhotoVaultApp: App {
    @UIApplicationDelegateAdaptor(PhotoVaultAppDelegate.self) private var appDelegate
    @StateObject private var syncManager: PhotoSyncManager

    init() {
        let manager = PhotoSyncManager()
        _syncManager = StateObject(wrappedValue: manager)
        PhotoVaultAppDelegate.syncManager = manager
    }

    var body: some Scene {
        WindowGroup {
            LibraryView(syncManager: syncManager)
        }
    }
}

final class PhotoVaultAppDelegate: NSObject, UIApplicationDelegate {
    static weak var syncManager: PhotoSyncManager?
    private let taskIdentifier = "com.homephotovault.ios.photo-sync"

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { [weak self] task in
            guard let processingTask = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self?.handleBackgroundSync(processingTask)
        }
        scheduleBackgroundSync()
        return true
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        scheduleBackgroundSync()
    }

    func application(
        _ application: UIApplication,
        handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        PhotoSyncManager.backgroundSessionCompletionHandler = completionHandler
    }

    private func handleBackgroundSync(_ task: BGProcessingTask) {
        scheduleBackgroundSync()
        task.expirationHandler = {
            task.setTaskCompleted(success: false)
        }
        guard let syncManager = Self.syncManager else {
            task.setTaskCompleted(success: false)
            return
        }
        Task { @MainActor in
            await syncManager.syncIfNeeded()
            task.setTaskCompleted(success: true)
        }
    }

    private func scheduleBackgroundSync() {
        let request = BGProcessingTaskRequest(identifier: taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            NSLog("Could not schedule photo sync: %@", error.localizedDescription)
        }
    }
}
