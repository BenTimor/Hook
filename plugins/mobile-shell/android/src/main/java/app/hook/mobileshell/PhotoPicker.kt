package app.hook.mobileshell

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import android.provider.MediaStore
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.exifinterface.media.ExifInterface
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.max

@InvokeArg
class PickImagesArgs {
  lateinit var source: String
  var limit: Int = 6
}

/** Native source selection, with bounded decoding before anything crosses IPC. */
class PhotoPicker(
  private val activity: Activity,
  private val launch: (Invoke, Intent) -> Unit,
) {
  private val worker = Executors.newSingleThreadExecutor()
  private var pending: Invoke? = null
  private var limit = 6
  private var captureFile: File? = null
  private var captureUri: Uri? = null
  private var decoding = false

  fun pick(invoke: Invoke) {
    if (pending != null) { invoke.reject("A photo picker is already open."); return }
    try {
      val args = invoke.parseArgs(PickImagesArgs::class.java)
      require(args.source == "photos" || args.source == "camera") { "Unknown photo source." }
      limit = args.limit.coerceIn(1, 6)
      pending = invoke
      val intent = if (args.source == "photos") {
        val request = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
        // The contract selects the system photo picker, with an image-only
        // document picker fallback on older devices. No storage permission.
        if (limit == 1) ActivityResultContracts.PickVisualMedia().createIntent(activity, request)
        else ActivityResultContracts.PickMultipleVisualMedia(limit).createIntent(activity, request)
      } else {
        val directory = File(activity.cacheDir, "hook-photo-capture").apply { mkdirs() }
        // Discard captures left by a process which died before its callback.
        directory.listFiles()?.forEach { it.delete() }
        val file = File.createTempFile("capture-", ".jpg", directory)
        captureFile = file
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.hook.photos", file)
        captureUri = uri
        Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
          putExtra(MediaStore.EXTRA_OUTPUT, uri)
          clipData = ClipData.newRawUri("Photo", uri)
          addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
      }
      // Delegating capture to the installed camera does not require Hook to
      // request CAMERA permission or save a photo in the public library.
      launch(invoke, intent)
    } catch (error: Exception) {
      cleanup(); pending = null
      invoke.reject(if (error is android.content.ActivityNotFoundException)
        "No app is available to open this photo source." else "Could not open the photo source. Please try again.")
    }
  }

  fun result(invoke: Invoke, result: ActivityResult) {
    if (pending?.id != invoke.id) return
    if (result.resultCode != Activity.RESULT_OK) {
      cleanup(); pending = null
      invoke.resolve(JSObject().put("images", JSArray())); return
    }
    val captured = captureUri
    val uris = if (captured != null) listOf(captured) else {
      val data = result.data
      val clip = data?.clipData
      if (clip != null) (0 until clip.itemCount).map { clip.getItemAt(it).uri }
      else listOfNotNull(data?.data)
    }
    val selected = uris.distinct().take(limit)
    decoding = true
    worker.execute {
      var images: JSArray? = null
      try {
        val prepared = JSArray()
        for (uri in selected) prepared.put(decode(uri))
        images = prepared
      } catch (_: Exception) {
        // Report after returning to the UI thread; a destroyed activity has
        // already rejected this invoke and must never receive a second result.
      } finally {
        val prepared = images
        activity.runOnUiThread {
          if (pending?.id == invoke.id) {
            if (prepared != null) invoke.resolve(JSObject().put("images", prepared))
            else invoke.reject("Could not prepare the photos. Please try again.")
          }
          cleanup(); pending = null; decoding = false
        }
      }
    }
  }

  private fun decode(uri: Uri): JSObject {
    val resolver = activity.contentResolver
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, options) }
    require(options.outWidth > 0 && options.outHeight > 0) { "Not a readable photo" }
    options.inSampleSize = 1
    while (max(options.outWidth, options.outHeight) / options.inSampleSize > 3200) options.inSampleSize *= 2
    options.inJustDecodeBounds = false
    val decoded = resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, options) }
      ?: throw IllegalArgumentException("Not a readable photo")
    val orientation = runCatching { resolver.openInputStream(uri).use { stream ->
      if (stream == null) ExifInterface.ORIENTATION_NORMAL
      else ExifInterface(stream).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
    val matrix = Matrix().apply {
      when (orientation) {
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
        ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
        ExifInterface.ORIENTATION_TRANSPOSE -> { setRotate(90f); postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
        ExifInterface.ORIENTATION_TRANSVERSE -> { setRotate(-90f); postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(-90f)
      }
      val scale = minOf(1f, 1600f / max(decoded.width, decoded.height))
      postScale(scale, scale)
    }
    var prepared: Bitmap? = null
    try {
      val image = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
      prepared = image
      val png = resolver.getType(uri) == "image/png"
      val bytes = ByteArrayOutputStream().use { output ->
        check(image.compress(if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG, 88, output))
        output.toByteArray()
      }
      return JSObject().put("dataUrl", "data:image/${if (png) "png" else "jpeg"};base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}")
        .put("width", image.width).put("height", image.height)
    } finally {
      if (prepared !== decoded) prepared?.recycle()
      decoded.recycle()
    }
  }

  private fun cleanup() {
    captureUri?.let { activity.revokeUriPermission(it, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) }
    captureFile?.delete()
    captureFile = null; captureUri = null
  }

  fun close() {
    // An in-progress decode still needs its capture until it has completed.
    worker.shutdown()
    if (pending != null) pending?.reject("The photo picker was closed.")
    pending = null
    if (!decoding) cleanup()
  }
}
