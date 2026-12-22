/**
 * A `200` whose never-ending body records whether it was cancelled: what a host
 * that ignores `Range` answers a ranged request with.
 */
export const unrangedResponse = () => {
  const state = { cancelled: false };

  const body = new ReadableStream<Uint8Array>(
    {
      cancel() {
        state.cancelled = true;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    },
    { highWaterMark: 0 }
  );

  return { response: new Response(body, { status: 200 }), state };
};
