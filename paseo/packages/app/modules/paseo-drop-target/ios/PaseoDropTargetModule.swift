import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

/// A view that accepts drops of images, videos and files from other apps (or this one). Each item
/// is copied into the app's temporary folder and handed to JS as a file URI, the way the document
/// picker hands over a picked file; JS attaches it through the composer's own path.
public class PaseoDropTargetModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PaseoDropTarget")

    View(PaseoDropTargetView.self) {
      Events("onDragActiveChange", "onDropItems")

      Prop("enabled") { (view: PaseoDropTargetView, enabled: Bool) in
        view.enabled = enabled
        if !enabled { view.setDragActive(false) }
      }
    }
  }
}

final class PaseoDropTargetView: ExpoView, UIDropInteractionDelegate {
  let onDragActiveChange = EventDispatcher()
  let onDropItems = EventDispatcher()
  var enabled = true
  private var dragActive = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addInteraction(UIDropInteraction(delegate: self))
  }

  func setDragActive(_ active: Bool) {
    guard active != dragActive else { return }
    dragActive = active
    onDragActiveChange(["active": active])
  }

  /// The type to load an item as. Images prefer a format the composer sends as an image (JPEG or
  /// PNG; Photos converts HEIC on request). Plain text with no file behind it is left to the text
  /// view under the finger.
  static func loadableType(_ provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    if types.contains(where: { $0.conforms(to: .image) }) {
      for preferred in [UTType.jpeg, UTType.png] where provider.hasItemConformingToTypeIdentifier(preferred.identifier) {
        return preferred
      }
      return types.first { $0.conforms(to: .image) }
    }
    if let movie = types.first(where: { $0.conforms(to: .movie) }) { return movie }
    let isTextOnly = types.allSatisfy { $0.conforms(to: .text) || $0.conforms(to: .url) }
    if isTextOnly && provider.suggestedName == nil { return nil }
    return types.first { $0.conforms(to: .data) }
  }

  func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
    return session.items.contains { Self.loadableType($0.itemProvider) != nil }
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: UIDropSession) {
    setDragActive(enabled)
  }

  func dropInteraction(
    _ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession
  ) -> UIDropProposal {
    setDragActive(enabled)
    return UIDropProposal(operation: enabled ? .copy : .forbidden)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) {
    setDragActive(false)
  }

  func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) {
    setDragActive(false)
  }

  func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
    setDragActive(false)
    guard enabled else { return }
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent("paseo-drops", isDirectory: true)
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let group = DispatchGroup()
    let lock = NSLock()
    var results: [Int: [String: Any]] = [:]

    for (index, item) in session.items.enumerated() {
      let provider = item.itemProvider
      guard let type = Self.loadableType(provider) else { continue }
      group.enter()
      provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
        defer { group.leave() }
        // The system deletes `url` when this returns: copy it out first.
        guard let url else { return }
        guard let copied = Self.copy(url, provider: provider, type: type, index: index, into: folder)
        else { return }
        lock.lock()
        results[index] = copied
        lock.unlock()
      }
    }

    group.notify(queue: .main) { [weak self] in
      let items = results.keys.sorted().compactMap { results[$0] }
      if !items.isEmpty { self?.onDropItems(["items": items]) }
    }
  }

  private static func copy(
    _ url: URL, provider: NSItemProvider, type: UTType, index: Int, into folder: URL
  ) -> [String: Any]? {
    let manager = FileManager.default
    var name = provider.suggestedName ?? url.deletingPathExtension().lastPathComponent
    if name.isEmpty { name = "item-\(index + 1)" }
    // The name's extension must say what the bytes are: a HEIC photo loaded as JPEG is a .jpeg.
    let current = (name as NSString).pathExtension
    let named = current.isEmpty ? nil : UTType(filenameExtension: current)
    if let ext = type.preferredFilenameExtension, named.map({ !$0.conforms(to: type) }) ?? true {
      if named != nil { name = (name as NSString).deletingPathExtension }
      name += ".\(ext)"
    }
    let itemFolder = folder.appendingPathComponent(String(index), isDirectory: true)
    let destination = itemFolder.appendingPathComponent(name)
    do {
      try manager.createDirectory(at: itemFolder, withIntermediateDirectories: true)
      try manager.copyItem(at: url, to: destination)
    } catch {
      return nil
    }
    let size = (try? manager.attributesOfItem(atPath: destination.path)[.size] as? NSNumber)?
      .intValue ?? 0
    return [
      "uri": destination.absoluteString,
      "fileName": name,
      "mimeType": type.preferredMIMEType ?? "application/octet-stream",
      "size": size,
    ]
  }
}
