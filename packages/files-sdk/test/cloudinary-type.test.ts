import { describe, expect, test } from "bun:test";

import { cloudinaryContentType } from "../src/internal/cloudinary-type.js";
import { inferTypeFromName } from "../src/internal/mime.js";

// Every format in Cloudinary's supported formats tables.
const FORMATS = {
  image:
    "3ds ai arw avif bmp bw cr2 cr3 djvu dng eps eps3 ept fbx flif gif glb gltf hdp heic heif ico indd jp2 jpe jpeg jpg jxl jxr obj pdf ply png ps psd svg tga tif tiff u3ma usdz wdp webp",
  video:
    "3g2 3gp aac aiff amr avi flac flv m2ts m3u8 m4a mkv mov mp3 mp4 mpd mpeg mts mxf ogg ogv opus ts wav webm wmv",
};

describe("cloudinaryContentType", () => {
  test.each(Object.entries(FORMATS))(
    "gives each %s format the type its extension has",
    (kind, formats) => {
      for (const format of formats.split(" ")) {
        const known = inferTypeFromName(`asset.${format}`);

        expect(cloudinaryContentType(kind, format)).toBe(
          known === "application/octet-stream" ? `${kind}/${format}` : known
        );
      }
    }
  );

  test("has none for a raw asset, or one without a format", () => {
    expect(cloudinaryContentType("raw", "jpg")).toBeUndefined();
    expect(cloudinaryContentType("image", undefined)).toBeUndefined();
    expect(cloudinaryContentType(undefined, "jpg")).toBeUndefined();
  });
});
