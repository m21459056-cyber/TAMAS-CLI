/** Read at most `max` bytes of a response body and cancel the rest (a hostile server must not exhaust memory). */
export async function readCappedText(res: Response, max: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const v = value as Uint8Array;
      const take = Math.min(v.byteLength, max - total);
      chunks.push(v.subarray(0, take));
      total += take;
      if (take < v.byteLength) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/** Drop an unread response body so the socket can be reused instead of leaking. */
export async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}
