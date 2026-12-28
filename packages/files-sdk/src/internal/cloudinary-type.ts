// Cloudinary's formats are file extensions, which often aren't what the type is
// called (`jpg`, `svg`, `mov`), and it keeps a PDF as an "image" and an MP3 as a
// "video". These are the formats it documents whose type isn't simply
// `image/<format>` or `video/<format>`. The whole `mime` table would do, but it
// would add half again to the size of `files-sdk/events`.
const TYPES = new Map([
  ["3ds", "image/x-3ds"],
  ["3g2", "video/3gpp2"],
  ["3gp", "video/3gpp"],
  ["aac", "audio/aac"],
  ["ai", "application/postscript"],
  ["aiff", "audio/x-aiff"],
  ["amr", "audio/amr"],
  ["avi", "video/x-msvideo"],
  ["djvu", "image/vnd.djvu"],
  ["dng", "image/x-adobe-dng"],
  ["eps", "application/postscript"],
  ["fbx", "application/vnd.autodesk.fbx"],
  ["flac", "audio/x-flac"],
  ["flv", "video/x-flv"],
  ["glb", "model/gltf-binary"],
  ["gltf", "model/gltf+json"],
  ["ico", "image/vnd.microsoft.icon"],
  ["jpe", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["m2ts", "video/mp2t"],
  ["m3u8", "application/vnd.apple.mpegurl"],
  ["m4a", "audio/mp4"],
  ["mkv", "video/x-matroska"],
  ["mov", "video/quicktime"],
  ["mp3", "audio/mpeg"],
  ["mpd", "application/dash+xml"],
  ["mts", "video/mp2t"],
  ["mxf", "application/mxf"],
  ["obj", "model/obj"],
  ["ogg", "audio/ogg"],
  ["ogv", "video/ogg"],
  ["opus", "audio/ogg"],
  ["pdf", "application/pdf"],
  ["ps", "application/postscript"],
  ["psd", "image/vnd.adobe.photoshop"],
  ["svg", "image/svg+xml"],
  ["tga", "image/x-tga"],
  ["tif", "image/tiff"],
  ["ts", "video/mp2t"],
  ["usdz", "model/vnd.usdz+zip"],
  ["wav", "audio/wav"],
  ["wdp", "image/vnd.ms-photo"],
  ["wmv", "video/x-ms-wmv"],
]);

/**
 * The content type of a Cloudinary asset, from its resource type and stored
 * format, or `undefined` for a raw one.
 */
export const cloudinaryContentType = (
  kind: string | undefined,
  format: string | undefined
): string | undefined =>
  format && (kind === "image" || kind === "video")
    ? (TYPES.get(format) ?? `${kind}/${format}`)
    : undefined;
