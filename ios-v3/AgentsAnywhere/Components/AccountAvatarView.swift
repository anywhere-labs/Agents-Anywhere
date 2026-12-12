import SwiftUI
import UIKit

@MainActor
private final class AccountAvatarImageCache {
    static let shared = AccountAvatarImageCache()
    private let cache = NSCache<NSURL, UIImage>()

    private init() {
        cache.countLimit = 64
    }

    func image(for url: URL) -> UIImage? {
        cache.object(forKey: url as NSURL)
    }

    func store(_ image: UIImage, for url: URL) {
        cache.setObject(image, forKey: url as NSURL)
    }
}

struct AccountAvatarView: View {
    let displayName: String
    var avatarURL: URL? = nil
    let size: CGFloat

    @State private var loadedImage: UIImage?
    @State private var loadedForURL: URL?

    private var activeImage: UIImage? {
        guard let avatarURL else { return nil }
        if loadedForURL == avatarURL, let loadedImage {
            return loadedImage
        }
        return AccountAvatarImageCache.shared.image(for: avatarURL)
    }

    var body: some View {
        Group {
            if let uiImage = activeImage {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
            } else {
                initialsCircle
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .task(id: avatarURL) {
            await loadAvatarIfNeeded()
        }
    }

    private func loadAvatarIfNeeded() async {
        guard let url = avatarURL else {
            loadedImage = nil
            loadedForURL = nil
            return
        }
        if let cached = AccountAvatarImageCache.shared.image(for: url) {
            loadedImage = cached
            loadedForURL = url
            return
        }
        var request = URLRequest(url: url)
        request.cachePolicy = .returnCacheDataElseLoad
        request.setValue("", forHTTPHeaderField: "Referer")
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                return
            }
            if let image = UIImage(data: data) {
                AccountAvatarImageCache.shared.store(image, for: url)
                loadedImage = image
                loadedForURL = url
            }
        } catch {
            // Keep crisp initial fallback on network failure.
        }
    }

    private var initialsCircle: some View {
        Text(displayName.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?")
            .font(.system(size: max(size * 0.38, 14), weight: .semibold, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Color(red: 0.12, green: 0.66, blue: 0.38))
    }
}
