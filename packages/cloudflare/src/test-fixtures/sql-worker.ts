import { CloudflareSqlDatabase, type CloudflareSqlStorage } from "../sql";

export class SqlFixture {
  constructor(private readonly state: { storage: CloudflareSqlStorage }) {}

  async fetch() {
    const database = new CloudflareSqlDatabase(this.state.storage);
    database.exec(`CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT);
      CREATE TABLE audit (id INTEGER PRIMARY KEY);
      CREATE TRIGGER record_audit AFTER INSERT ON records
      BEGIN INSERT INTO audit VALUES (new.id); END;`);
    const inserted = database.prepare("INSERT INTO records(value) VALUES (?)").run("first");
    const updated = database.run("UPDATE records SET value = ? WHERE id = ?", ["updated", 1]);
    const unchanged = database.run("UPDATE records SET value = ? WHERE id = ?", ["absent", 99]);
    try {
      database.transaction(() => {
        database.run("INSERT INTO records(value) VALUES (?)", ["rolled back"]);
        throw new Error("rollback");
      })();
    } catch {}
    database
      .transaction(() => {
        database.run("INSERT INTO records(value) VALUES (?)", ["outer"]);
        try {
          database.transaction(() => {
            database.run("INSERT INTO records(value) VALUES (?)", ["inner"]);
            throw new Error("nested rollback");
          })();
        } catch {}
      })
      .immediate();
    const bound = database
      .query("SELECT ? AS enabled, ? AS count, hex(?) AS bytes")
      .get(true, 42n, new Uint8Array([1, 255]));
    let unsafeIntegerRejected = false;
    try {
      database.query("SELECT ?").get(9007199254740993n);
    } catch (error) {
      unsafeIntegerRejected = error instanceof RangeError;
    }
    return Response.json({
      inserted,
      updated,
      unchanged,
      bound,
      unsafeIntegerRejected,
      records: database.query("SELECT * FROM records ORDER BY id").all(),
      audit: database.query("SELECT * FROM audit ORDER BY id").all(),
      missing: database.query("SELECT * FROM records WHERE id = ?").get(99),
    });
  }
}

export default {
  fetch(
    request: Request,
    env: { SQL: { getByName(name: string): { fetch(request: Request): Promise<Response> } } },
  ) {
    return env.SQL.getByName(new URL(request.url).pathname).fetch(request);
  },
};
