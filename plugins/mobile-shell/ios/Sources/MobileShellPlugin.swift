import AVFoundation
import ImageIO
import PhotosUI
import Tauri
import UIKit
import UniformTypeIdentifiers

private struct PickImagesArgs: Decodable {
  let source: String
  let limit: Int
}

private struct PickedImage: Encodable {
  let dataUrl: String
  let width: Int
  let height: Int
}

private struct PickedImages: Encodable { let images: [PickedImage] }

class MobileShellPlugin: Plugin, PHPickerViewControllerDelegate,
  UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIAdaptivePresentationControllerDelegate {
  private var pending: Invoke?
  private let imageQueue = DispatchQueue(label: "app.hook.photo-drafts", qos: .userInitiated)

  @objc public func pickImages(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PickImagesArgs.self)
    guard args.source == "photos" || args.source == "camera" else {
      invoke.reject("Unknown photo source."); return
    }
    DispatchQueue.main.async {
      guard self.pending == nil else { invoke.reject("A photo picker is already open."); return }
      self.pending = invoke
      if args.source == "camera" {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
          self.fail("This device has no available camera."); return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: self.showCamera()
        case .notDetermined:
          AVCaptureDevice.requestAccess(for: .video) { allowed in
            DispatchQueue.main.async {
              if allowed { self.showCamera() }
              else { self.fail("Camera access is off. Allow it for Hook in Settings to take a photo.") }
            }
          }
        default: self.fail("Camera access is off. Allow it for Hook in Settings to take a photo.")
        }
      } else {
        var configuration = PHPickerConfiguration()
        configuration.filter = .images
        configuration.selectionLimit = max(1, min(args.limit, 6))
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        self.present(picker)
      }
    }
  }

  private func present(_ picker: UIViewController) {
    guard let controller = manager.viewController, controller.presentedViewController == nil else {
      fail("Could not open the photo picker. Close the current dialog and try again."); return
    }
    controller.present(picker, animated: true)
    picker.presentationController?.delegate = self
  }

  private func showCamera() {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.cameraCaptureMode = .photo
    picker.delegate = self
    picker.modalPresentationStyle = .fullScreen
    present(picker)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    guard !results.isEmpty else { finish([]); return }
    let group = DispatchGroup()
    let lock = NSLock()
    var images = [PickedImage?](repeating: nil, count: results.count)
    for (index, result) in results.enumerated() {
      group.enter()
      // File URLs are temporary: decode within this callback. ImageIO bounds
      // the decode to 1600px and applies EXIF orientation, including HEIC.
      result.itemProvider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
        let image: PickedImage? = self.imageQueue.sync {
          autoreleasepool { url.flatMap { self.decode($0) } }
        }
        lock.lock(); images[index] = image; lock.unlock()
        group.leave()
      }
    }
    group.notify(queue: .main) {
      let complete = images.compactMap { $0 }
      if complete.count != results.count { self.fail("Some photos could not be opened. Please try again.") }
      else { self.finish(complete) }
    }
  }

  private func decode(_ url: URL) -> PickedImage? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 1600,
      ] as CFDictionary) else { return nil }
    let image = UIImage(cgImage: thumbnail)
    let png = (CGImageSourceGetType(source) as String?) == UTType.png.identifier
    return encode(image, png: png)
  }

  private func encode(_ image: UIImage, png: Bool = false) -> PickedImage? {
    guard let data = png ? image.pngData() : image.jpegData(compressionQuality: 0.88) else { return nil }
    return PickedImage(dataUrl: "data:image/\(png ? "png" : "jpeg");base64,\(data.base64EncodedString())",
      width: Int(image.size.width * image.scale), height: Int(image.size.height * image.scale))
  }

  func imagePickerController(_ picker: UIImagePickerController,
    didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    picker.dismiss(animated: true)
    guard let original = info[.originalImage] as? UIImage else {
      fail("The camera did not return a photo."); return
    }
    imageQueue.async {
      let image: PickedImage? = autoreleasepool {
        let scale = min(1, 1600 / max(original.size.width, original.size.height))
        let size = CGSize(width: max(1, (original.size.width * scale).rounded()),
          height: max(1, (original.size.height * scale).rounded()))
        let format = UIGraphicsImageRendererFormat(); format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in
          original.draw(in: CGRect(origin: .zero, size: size))
        }
        return self.encode(resized)
      }
      DispatchQueue.main.async {
        if let image = image { self.finish([image]) }
        else { self.fail("Could not prepare the photo. Please try again.") }
      }
    }
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true); finish([])
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish([]) }

  private func finish(_ images: [PickedImage]) {
    let invoke = pending; pending = nil
    invoke?.resolve(PickedImages(images: images))
  }

  private func fail(_ message: String) {
    let invoke = pending; pending = nil
    invoke?.reject(message)
  }
}

@_cdecl("init_plugin_mobile_shell")
public func initPlugin() -> Plugin { MobileShellPlugin() }
