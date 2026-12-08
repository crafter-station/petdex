import Foundation

// SwiftPM's generated resource accessor for an executable checks only the .app root and the build
// machine's path, then traps. The packaged app keeps the bundle in Contents/Resources.
enum PetdexResources {
    private static let bundleName = "PetdexMacOS_PetdexMacOS.bundle"

    private static let bundle: Bundle? = {
        let candidates: [URL?] = [
            Bundle.main.resourceURL,
            Bundle.main.bundleURL,
            Bundle.main.executableURL?.deletingLastPathComponent(),
        ]
        for case let directory? in candidates {
            if let bundle = Bundle(url: directory.appendingPathComponent(bundleName)) {
                return bundle
            }
        }
        return nil
    }()

    static func url(forResource name: String, withExtension ext: String, subdirectory: String? = nil) -> URL? {
        bundle?.url(forResource: name, withExtension: ext, subdirectory: subdirectory)
    }
}
