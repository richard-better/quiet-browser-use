import type { CloudflareSqlDatabase } from "@quietlabs/cloudflare/sql";
import { z } from "zod";
import { browserArtifactKindSchema } from "../service/artifact-transfer";

type ArtifactKind = z.infer<typeof browserArtifactKindSchema>;
const policySchema = z.object({
  revoked: z.union([z.literal(0), z.literal(1)]),
  discarded: z.union([z.literal(0), z.literal(1)]),
});

/** Durable browser-cache authority survives host reloads and lost credential replies. */
export class BrowserArtifactPolicy {
  constructor(private readonly database: CloudflareSqlDatabase) {
    database.transaction(() => {
      database.exec(`CREATE TABLE IF NOT EXISTS browser_run_policy(run TEXT PRIMARY KEY, revoked INTEGER NOT NULL CHECK(revoked IN (0,1)), discarded INTEGER NOT NULL CHECK(discarded IN (0,1)));
        CREATE TABLE IF NOT EXISTS browser_artifact_kind(run TEXT NOT NULL, artifact TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('download','recording','network-log')), PRIMARY KEY(run,artifact));`);
      // Old rows have neither a proven initial policy nor trusted artifact classification.
      database.exec("INSERT OR IGNORE INTO browser_run_policy SELECT id,1,0 FROM browser_runs");
    })();
  }

  admit(run: string) {
    this.database.run("INSERT OR IGNORE INTO browser_run_policy VALUES(?,0,0)", [run]);
  }

  revoke(run: string) {
    this.database.run("UPDATE browser_run_policy SET revoked=1 WHERE run=?", [run]);
  }

  discard(run: string) {
    this.database.run("UPDATE browser_run_policy SET discarded=1 WHERE run=?", [run]);
  }

  state(run: string) {
    return policySchema.parse(
      this.database.query("SELECT revoked,discarded FROM browser_run_policy WHERE run=?").get(run),
    );
  }

  kind(run: string, artifact: string): ArtifactKind | undefined {
    const row = this.database
      .query("SELECT kind FROM browser_artifact_kind WHERE run=? AND artifact=?")
      .get(run, artifact);
    return row ? z.object({ kind: browserArtifactKindSchema }).parse(row).kind : undefined;
  }

  classify(run: string, artifact: string, kind: ArtifactKind) {
    const previous = this.kind(run, artifact);
    if (previous !== undefined && previous !== kind)
      throw new Error("Browser artifact classification changed; preserve the retained bytes.");
    this.database.run("INSERT OR IGNORE INTO browser_artifact_kind VALUES(?,?,?)", [
      run,
      artifact,
      kind,
    ]);
  }

  allows(run: string, artifact: string) {
    const state = this.state(run);
    if (state.discarded) return false;
    const kind = this.kind(run, artifact);
    return kind === "download" || (kind !== undefined && state.revoked === 0);
  }
}
