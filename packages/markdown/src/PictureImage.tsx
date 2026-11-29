import { pictureMissing, usePictureSource } from "./pictures.ts";

/**
 * One picture named by id, drawn wherever the dialect is drawn.
 *
 * A document, a chat reply and the phone's sheet all end up here, so a picture
 * is the same picture everywhere and none of them has to know where the bytes
 * come from. While it loads — or when it cannot be fetched — the caption stands
 * in its place, which is why the alt text is worth writing.
 */
export interface PictureImageProps {
  id: string;
  alt?: string;
  className?: string;
  loading?: "lazy" | "eager";
}

export function PictureImage({ id, alt, className, loading }: PictureImageProps) {
  const source = usePictureSource(id);
  if (!source) {
    return (
      <span
        className={`hook-picture-pending${className ? ` ${className}` : ""}`}
        data-picture={id}
        role="img"
        aria-label={alt || "Picture"}
        title={pictureMissing(id) ? "This picture could not be loaded." : "Loading picture…"}
      >
        {alt || "Picture"}
      </span>
    );
  }
  return (
    <img
      className={className}
      src={source}
      alt={alt ?? ""}
      loading={loading}
      referrerPolicy="no-referrer"
    />
  );
}
