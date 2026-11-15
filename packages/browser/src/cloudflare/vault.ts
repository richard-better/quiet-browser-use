import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { browserVaultOrigin } from "./contract";
import type { BrowserVaultProperties, CloudflareBrowserAllocation } from "./deployment";

/** The only personal-data reads a browser makes: fillable login summaries, then one password. */
const logins = /^\/v1\/data\/browser-logins(?:\/([^/]+)\/revisions\/([^/]+)\/password)?$/u;

/**
 * The browser Container's Vault, reached only through its Durable Object's interception of
 * `browserVaultOrigin`. The Container presents its boot token; this checks it against the boot
 * the interception was registered for and forwards through the allocation's private personal-data
 * Worker, whose runtime capability never enters the Container. Pages in the browser can reach the
 * same origin but hold no token.
 */
export async function serveBrowserVault(
  request: Request,
  properties: BrowserVaultProperties,
  allocation: (provisioningId: string) => Promise<CloudflareBrowserAllocation>,
): Promise<Response> {
  const url = new URL(request.url);
  const expected = Buffer.from(`Bearer ${properties.token}`);
  const presented = Buffer.from(request.headers.get("authorization") ?? "");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected))
    return new Response(null, { status: 401 });
  const match = logins.exec(url.pathname);
  if (
    url.origin !== browserVaultOrigin ||
    url.search ||
    !match ||
    request.method !== (match[1] ? "POST" : "GET")
  )
    return new Response(null, { status: 403 });
  const record = await allocation(properties.provisioningId);
  if (
    record.id !== properties.provisioningId ||
    record.ownerId !== properties.ownerId ||
    record.databaseID !== properties.databaseID ||
    record.status !== "active"
  )
    return new Response(null, { status: 403 });
  if (!record.vault) return Response.json({ logins: [] }, { status: match[1] ? 404 : 200 });
  const response = await record.vault(url.pathname, {
    method: request.method,
    signal: request.signal,
    redirect: "manual",
  });
  // Only the body and its type return; personal data's other headers stay on this side.
  const headers = new Headers();
  const type = response.headers.get("content-type");
  if (type) headers.set("content-type", type);
  return new Response(response.body, { status: response.status, headers });
}
