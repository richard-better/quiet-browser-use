import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

const CHUNK_BYTES = 1024 * 1024;
type ArchiveClient = (path: string, init?: RequestInit) => Promise<Response>;

function socketClient(socket: string, token: string): ArchiveClient {
  // SAFETY: Bun extends RequestInit with `unix` to route fetch through a Unix domain socket.
  return (path, init = {}) =>
    fetch(`http://runtime${path}`, {
      ...init,
      unix: socket,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
    } as RequestInit);
}

async function checked(response: Response) {
  if (!response.ok) throw new Error(`Workspace baseline request failed (${response.status}).`);
  return response;
}

/** Capture the isolated installation's workspace archive once and return its stable SHA-256. */
export async function captureWorkspaceBaseline(
  socket: string,
  token: string,
  path: string,
  request = socketClient(socket, token),
) {
  const response = await checked(await request("/v1/workspace/archive"));
  const bytes = new Uint8Array(await response.arrayBuffer());
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  return createHash("sha256").update(bytes).digest("hex");
}

/** Restore the named workspace baseline through Runtime's chunked archive import API. */
export async function restoreWorkspaceBaseline(
  socket: string,
  token: string,
  path: string,
  request = socketClient(socket, token),
) {
  const bytes = await readFile(path);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const start = await checked(
    await request("/v1/workspace/archive/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ size: bytes.byteLength, sha256: hash }),
    }),
  );
  const { uploadId } = z.object({ uploadId: z.uuid() }).parse(await start.json());
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES)
    await checked(
      await request(`/v1/workspace/archive/uploads/${uploadId}/${offset}`, {
        method: "PUT",
        body: bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, bytes.byteLength)),
      }),
    );
  await checked(
    await request(`/v1/workspace/archive/uploads/${uploadId}/commit`, { method: "POST" }),
  );
  return hash;
}
