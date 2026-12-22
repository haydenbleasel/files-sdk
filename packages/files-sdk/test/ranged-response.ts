/** How a storage host serves `bytes`: whole, or the slice `Range` asks for. */
export const rangedResponse = (
  request: Request,
  bytes: Uint8Array,
  contentType = "application/octet-stream"
): Response => {
  const headers = { "content-type": contentType };

  const range = /^bytes=(?<start>\d+)-(?<end>\d*)$/u.exec(
    request.headers.get("range") ?? ""
  );

  if (!range) {
    return new Response(bytes as BodyInit, { headers });
  }

  const start = Number(range.groups?.start);

  if (start >= bytes.byteLength) {
    return new Response(null, { status: 416 });
  }

  const end = range.groups?.end
    ? Number(range.groups.end) + 1
    : bytes.byteLength;

  return new Response(bytes.subarray(start, end) as BodyInit, {
    headers,
    status: 206,
  });
};
