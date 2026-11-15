import { z } from "zod";

/** What the Browser Durable Object registers its Vault interception with, for one boot. */
export const browserVaultPropertiesSchema = z
  .object({
    ownerId: z.string().min(1).max(512),
    databaseID: z.uuid(),
    provisioningId: z.uuid(),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict();
export type BrowserVaultProperties = z.infer<typeof browserVaultPropertiesSchema>;

/** The owner a Browser Durable Object serves. */
export const ownerSchema = z
  .object({ ownerId: z.string().min(1).max(512), databaseID: z.uuid() })
  .strict();
export type CloudflareBrowserOwner = z.infer<typeof ownerSchema>;
/** The owner's allocation as the deployment that hosts the browser records it. */
export interface CloudflareBrowserAllocation {
  id: string;
  ownerId: string;
  databaseID: string;
  status: string;
  /**
   * A request to the allocation's private personal-data API path, present only when it has one;
   * it adds the runtime capability that never enters the Container.
   */
  vault?: (path: string, init: RequestInit) => Promise<Response>;
}
/** What the browser needs from the deployment around it. */
export interface CloudflareBrowserDeployment {
  allocation(provisioningId: string): Promise<CloudflareBrowserAllocation>;
  /** The custody generation the owner's current Runtime holds. */
  writerGeneration(owner: CloudflareBrowserOwner): Promise<string | null>;
  /** Where this owner's sealed profile checkpoints and downloads live in the output bucket. */
  storagePrefix(owner: CloudflareBrowserOwner): string;
  /** Refuses unless the allocation is being erased and this object is the owner's browser. */
  assertErasure(allocationId: string, owner: CloudflareBrowserOwner): Promise<void>;
  /** The Vault entrypoint that answers the Container's `browserVaultOrigin`. */
  vault(properties: BrowserVaultProperties): { fetch(request: Request): Promise<Response> };
}
