import type { SqlDatabase } from "@quietlabs/sql";
import type { VaultCipher } from "./cipher";
import { LoginRecords } from "./login-records";
export { LoginError, type StoredLogin } from "./login-records";

/** Promise-compatible native API over the synchronous transactional record operations. */
export class LoginStore {
  readonly records: LoginRecords;
  constructor(db: SqlDatabase, cipher: VaultCipher, clock?: () => Date, randomUuid?: () => string) {
    this.records = new LoginRecords(db, cipher, clock, randomUuid);
  }
  async list(...args: Parameters<LoginRecords["list"]>) {
    return this.records.list(...args);
  }
  async agentLogins(...args: Parameters<LoginRecords["agentLogins"]>) {
    return this.records.agentLogins(...args);
  }
  async agentPassword(...args: Parameters<LoginRecords["agentPassword"]>) {
    return this.records.agentPassword(...args);
  }
  async get(...args: Parameters<LoginRecords["get"]>) {
    return this.records.get(...args);
  }
  async create(...args: Parameters<LoginRecords["create"]>) {
    return this.records.create(...args);
  }
  async update(...args: Parameters<LoginRecords["update"]>) {
    return this.records.update(...args);
  }
  async reveal(...args: Parameters<LoginRecords["reveal"]>) {
    return this.records.reveal(...args);
  }
  async trash(...args: Parameters<LoginRecords["trash"]>) {
    return this.records.trash(...args);
  }
  async restore(...args: Parameters<LoginRecords["restore"]>) {
    return this.records.restore(...args);
  }
  async setAccess(...args: Parameters<LoginRecords["setAccess"]>) {
    return this.records.setAccess(...args);
  }
}
