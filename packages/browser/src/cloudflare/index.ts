/**
 * The browser service on Cloudflare, Worker side: the owner's Browser Durable Object, the Vault
 * entrypoint its Container reaches, and Runtime's route to it. The Container's side is
 * `./cloudflare/container`; both follow `contract.ts`.
 */
export {
  CloudflareBrowserHost,
  cloudflareBrowserName,
  connectCloudflareBrowser,
  type CloudflareBrowserContainer,
  type CloudflareBrowserEnvironment,
  type CloudflareBrowserNamespace,
} from "./host";
export {
  browserVaultPropertiesSchema,
  type BrowserVaultProperties,
  type CloudflareBrowserAllocation,
  type CloudflareBrowserDeployment,
  type CloudflareBrowserOwner,
} from "./deployment";
export { serveBrowserVault } from "./vault";
