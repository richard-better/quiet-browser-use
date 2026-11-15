import { VaultCipher } from "./cipher";
import { Vault } from "./vault";

/*
 * Run by login-upgrade.test.ts: opens the vault as a host does, and dies as a power cut would, inside
 * the real upgrade's transaction, as it starts on its third row with two already rewritten.
 */
const seal = VaultCipher.prototype.seal;
let sealed = 0;
VaultCipher.prototype.seal = function (this: VaultCipher, ...args: Parameters<typeof seal>) {
  sealed += 1;
  if (sealed === 3) {
    console.log("rewrote-2-rows");
    process.kill(process.pid, "SIGKILL");
  }
  return seal.apply(this, args);
};

await Vault.open({
  path: process.env.VAULT_PATH!,
  masterKey: Buffer.from(process.env.VAULT_KEY!, "base64"),
});
console.log("finished-without-crashing");
