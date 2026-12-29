import type { FilesPlugin } from "../index.js";

/**
 * What every plugin that stores a transformed body has in common: only this
 * instance can read the stored bytes, and only from the start.
 */
export const transformedBody: Pick<FilesPlugin, "capabilities" | "event"> = {
  // Advertise what the plugin refuses, so `files.capabilities` (and the
  // `files-sdk/api` gateway, which picks redirect vs proxy from it) never
  // plans a presigned URL, a direct upload, a ranged read, or a resumable
  // upload that would throw.
  capabilities: (caps) => ({
    ...caps,
    publicUrl: false,
    rangeRead: false,
    resumable: false,
    signedUpload: { contentType: false, maxSize: false, supported: false },
    signedUrl: {
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    },
  }),
  // A provider event reports the stored object's size, not the caller's
  // (the transformed body); the stored ETag and type still describe it. The
  // event carries no object metadata, so an object this plugin didn't write
  // (a mixed bucket) can't be told apart: its size is cleared too.
  event: ({ size: _stored, ...event }) => event,
};
