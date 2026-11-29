import { documentImageSource } from "@hook/markdown";

export { documentImageSource };

const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** What the picture service takes. The server refuses anything bigger. */
const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
/** The old inline limit: a data URL had to fit in a 512 KB document. */
const MAX_INLINE_BYTES = 180 * 1024;
const rasterType = /^image\/(?:png|jpeg|gif|webp)$/;

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("This image could not be read."));
    reader.readAsDataURL(file);
  });
}

/**
 * A picture a person added, as a data URL ready to be stored.
 *
 * It goes to the picture store rather than into the Markdown: a document keeps
 * `hook:picture/pic_…`, so the text stays the size of text and the same picture
 * is the same id in every document and every chat. The picture endpoint takes
 * up to 8 MB, so this downscales for size, not for the old inline limit.
 */
export async function prepareDocumentImage(file: File): Promise<string> {
  if (!rasterType.test(file.type) || file.size > MAX_FILE_BYTES) {
    throw new Error("Choose a PNG, JPEG, GIF, or WebP image under 20 MB.");
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This image could not be read.");
  });
  try {
    if (file.size <= MAX_PICTURE_BYTES) return await readAsDataUrl(file);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image could not be resized.");
    for (const maxSide of [2048, 1600, 1280, 960]) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.9, 0.8, 0.7]) {
        const data = canvas.toDataURL("image/webp", quality);
        if (!documentImageSource(data)) continue;
        // base64 is 4/3 of the bytes; the service counts the bytes.
        if ((data.length * 3) / 4 <= MAX_PICTURE_BYTES) return data;
      }
    }
    throw new Error("This image is too large to add. Try a smaller file or use a link.");
  } finally {
    bitmap.close();
  }
}

/**
 * The old storage, kept for a build with no picture store to upload to: a data
 * URL small enough to live inside the 512 KB a document may be.
 */
export async function embedDocumentImage(file: File): Promise<string> {
  if (!rasterType.test(file.type) || file.size > MAX_FILE_BYTES) {
    throw new Error("Choose a PNG, JPEG, GIF, or WebP image under 20 MB.");
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This image could not be read.");
  });
  try {
    if (file.size <= MAX_INLINE_BYTES) return await readAsDataUrl(file);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image could not be resized.");
    for (const maxSide of [1280, 960, 640, 480]) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/webp", 0.8);
      if (data.length <= (MAX_INLINE_BYTES * 4) / 3 && documentImageSource(data)) return data;
    }
    throw new Error("This image is too large to embed. Try a smaller file or use a link.");
  } finally {
    bitmap.close();
  }
}
