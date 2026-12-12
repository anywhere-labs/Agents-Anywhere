// V2's exact `SidebarDrawer` (`ConcentricRectangle(corners: isFullyClosed ? .fixed(0) : .concentric)`)
// hosting `SidebarView` on the left and the single persistent `WKWebView` navigation card on the right.

import SwiftUI
import UIKit

struct ShellView: View {
    @Bindable var model: AppModel
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var isSidebarOpen = false
    @State private var webHost = NativeWebViewHost(opaqueBackground: true)
    #if DEBUG
    @State private var didApplyDebugSidebar = false
    #endif

    private var isRegularSplit: Bool {
        horizontalSizeClass == .regular
    }

    var body: some View {
        SidebarDrawer(
            isOpen: $isSidebarOpen,
            presentation: isRegularSplit ? .nativeSidebar : .drawer,
            configuration: .chat
        ) { _ in
            ChatSidebarHeaderView()
        } sidebar: { safeAreaInsets in
            SidebarView(
                model: model,
                safeAreaInsets: safeAreaInsets,
                onSelectDestination: { dest in
                    model.destination = dest
                    if !isRegularSplit {
                        isSidebarOpen = false
                    }
                }
            )
        } content: { _ in
            MainCardNavigationHost(
                model: model,
                webHost: webHost,
                destination: model.destination,
                onToggleSidebar: {
                    isSidebarOpen.toggle()
                }
            )
        }
        .ignoresSafeArea(.keyboard)
        .onChange(of: model.destination) { _, _ in
            if !isRegularSplit && isSidebarOpen {
                isSidebarOpen = false
            }
        }
        .onChange(of: isRegularSplit, initial: true) { _, regular in
            if regular {
                isSidebarOpen = true
            }
            #if DEBUG
            if !regular && !didApplyDebugSidebar && DebugLaunch.shouldOpenSidebarOnLaunch {
                didApplyDebugSidebar = true
                isSidebarOpen = true
            }
            #endif
        }
    }
}

private struct MainCardNavigationHost: UIViewControllerRepresentable {
    let model: AppModel
    let webHost: NativeWebViewHost
    let destination: MainDestination
    let onToggleSidebar: () -> Void

    final class Coordinator {
        let pageVC: EmbeddedWebPageViewController
        let nav: UINavigationController
        var lastDestination: MainDestination?

        init(model: AppModel, webHost: NativeWebViewHost) {
            let page = EmbeddedWebPageViewController(model: model, webHost: webHost)
            let navigation = UINavigationController(rootViewController: page)
            navigation.interactivePopGestureRecognizer?.isEnabled = false
            navigation.interactiveContentPopGestureRecognizer?.isEnabled = false
            navigation.navigationBar.tintColor = .label
            self.pageVC = page
            self.nav = navigation
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(model: model, webHost: webHost)
    }

    func makeUIViewController(context: Context) -> UINavigationController {
        let coordinator = context.coordinator
        coordinator.pageVC.onMenuTapped = onToggleSidebar
        coordinator.lastDestination = destination
        coordinator.pageVC.configure(for: destination)
        return coordinator.nav
    }

    func updateUIViewController(_ uiViewController: UINavigationController, context: Context) {
        let coordinator = context.coordinator
        coordinator.pageVC.onMenuTapped = onToggleSidebar
        if coordinator.lastDestination != destination {
            coordinator.lastDestination = destination
            coordinator.pageVC.configure(for: destination)
        }
    }
}
