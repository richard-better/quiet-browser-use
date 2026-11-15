import { z } from "zod";

/** Read one committed watch frame and release the durable subscription immediately. */
export async function evidenceBody(
  response: Pick<Response, "status" | "json"> & { body?: ReadableStream<Uint8Array> | null },
  firstFrame = false,
): Promise<z.infer<ReturnType<typeof z.json>>> {
  if (!firstFrame || response.status < 200 || response.status >= 300)
    return z.json().parse(await response.json());
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Durable watch response has no body.");
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      text += decoder.decode(chunk.value, { stream: !chunk.done });
      const end = text.indexOf("\n");
      if (end >= 0) return z.json().parse(JSON.parse(text.slice(0, end)));
      if (chunk.done) throw new Error("Durable watch closed before its first frame.");
      if (text.length > 16 * 1024 * 1024)
        throw new Error("Durable watch frame exceeds evidence limit.");
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
