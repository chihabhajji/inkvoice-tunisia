import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dbStorage } from "../database/connection";
import { FORK_MIGRATIONS } from "../database/fork-migrations";
import { MIGRATIONS, runMigrations, setMigrationBackupsEnabled } from "../database/migrations";

function migrate(db: Database): void {
  setMigrationBackupsEnabled(false);
  try {
    dbStorage.run({ db, tenantId: "test-tenant" }, () => runMigrations());
  } finally {
    setMigrationBackupsEnabled(true);
  }
}

const upstreamLedger = (db: Database) =>
  db.query("SELECT version, name FROM schema_migrations ORDER BY version").all();
const forkLedger = (db: Database) =>
  (db.query("SELECT name FROM fork_migrations ORDER BY rowid").all() as { name: string }[]).map(
    (r) => r.name,
  );
const columns = (db: Database, table: string) =>
  (db.query("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(
    (c) => c.name,
  );

/**
 * A database as the fork made it while its migrations had numbers in upstream's
 * list: banking at 33, contact roles at 34, upstream's 33 to 35 at 35 to 37,
 * e-invoicing dropped at 38 and the service period at 39.
 */
function fromOldNumbering(): Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const upstream = (version: number) => MIGRATIONS.find((m) => m.version === version)!;
  const fork = (name: string) => FORK_MIGRATIONS.find((m) => m.name === name)!;
  const then = [
    ...MIGRATIONS.filter((m) => m.version <= 32),
    fork("banking_and_invoice_deliveries"),
    fork("remove_contact_roles"),
    upstream(33),
    upstream(34),
    upstream(35),
    fork("drop_einvoicing"),
    fork("recurring_service_period"),
  ];
  then.forEach((migration, i) => {
    migration.up(db);
    db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [
      i + 1,
      migration.name,
      `2026-11-${String((i % 28) + 1).padStart(2, "0")} 10:00:00`,
    ]);
  });
  return db;
}

describe("the fork's migrations", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
  });
  afterEach(() => db.close());

  test("leave upstream's list as upstream numbers it, and keep their own by name", () => {
    migrate(db);
    expect(upstreamLedger(db)).toEqual(MIGRATIONS.map(({ version, name }) => ({ version, name })));
    expect(forkLedger(db)).toEqual(FORK_MIGRATIONS.map((m) => m.name));
    const names = FORK_MIGRATIONS.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    expect(MIGRATIONS.filter((m) => names.includes(m.name))).toEqual([]);
  });

  test("a new database has the banking tables and nothing of e-invoicing", () => {
    migrate(db);
    const tables = (
      db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(["banks", "bank_accounts", "contacts"]));
    expect(tables.filter((name) => /einvoice|peppol/.test(name))).toEqual([]);
    expect(columns(db, "customers").filter((c) => /leitweg|siren|siret|peppol/.test(c))).toEqual(
      [],
    );
    expect(columns(db, "invoices")).toContain("bank_account_id");
    expect(columns(db, "recurring_invoices")).toContain("service_period_mode");
    expect(columns(db, "contacts")).not.toContain("role");
  });

  test("a second start runs nothing again", () => {
    migrate(db);
    db.run("UPDATE fork_migrations SET applied_at = 'then'");
    db.exec("ALTER TABLE customers ADD COLUMN leitweg_id TEXT");
    migrate(db);
    expect(db.query("SELECT DISTINCT applied_at FROM fork_migrations").all()).toEqual([
      { applied_at: "then" },
    ]);
    expect(columns(db, "customers")).toContain("leitweg_id");
  });

  test("one that has not run yet runs on the next start", () => {
    migrate(db);
    db.exec(`
      ALTER TABLE contacts ADD COLUMN role TEXT NOT NULL DEFAULT 'accountant';
      DELETE FROM fork_migrations WHERE name = 'remove_contact_roles';
      INSERT INTO banks (id, name) VALUES ('bank-1', 'Bank');
      INSERT INTO contacts (id, name, email, phone, bank_id, role, archived)
        VALUES ('contact-1', 'Alex', 'alex@example.com', '00123', 'bank-1', 'bank_manager', 1);
    `);
    migrate(db);
    const row = db.query("SELECT * FROM contacts WHERE id = 'contact-1'").get();
    expect(row).toMatchObject({ name: "Alex", phone: "00123", bank_id: "bank-1", archived: 1 });
    expect(row).not.toHaveProperty("role");
  });

  test("dropping e-invoicing takes its tables, columns and settings, and nothing else", () => {
    migrate(db);
    db.exec(`
      DELETE FROM fork_migrations WHERE name = 'drop_einvoicing';
      CREATE TABLE einvoice_documents (id TEXT PRIMARY KEY);
      CREATE TABLE peppol_participants (id TEXT PRIMARY KEY);
      ALTER TABLE customers ADD COLUMN leitweg_id TEXT;
      ALTER TABLE customers ADD COLUMN siren TEXT;
      INSERT INTO customers (id, name, leitweg_id) VALUES ('c1', 'Kunde GmbH', '99-1');
      INSERT INTO settings (key, value) VALUES ('einvoice_enabled', 'true'),
        ('peppol_sender_id', 'x'), ('company_street', 'Main'), ('company_country', 'TN');
    `);
    migrate(db);
    expect(
      db
        .query("SELECT name FROM sqlite_master WHERE name LIKE '%einvoice%' OR name LIKE 'peppol%'")
        .all(),
    ).toEqual([]);
    expect(columns(db, "customers")).not.toContain("leitweg_id");
    expect(columns(db, "customers")).not.toContain("siren");
    expect(db.query("SELECT name FROM customers WHERE id = 'c1'").get()).toEqual({
      name: "Kunde GmbH",
    });
    const keys = (db.query("SELECT key FROM settings").all() as { key: string }[]).map(
      (r) => r.key,
    );
    expect(keys).toContain("company_country");
    expect(keys).not.toContain("einvoice_enabled");
    expect(keys).not.toContain("peppol_sender_id");
    expect(keys).not.toContain("company_street");
  });
});

describe("a database from when the fork's migrations had numbers", () => {
  test("gets upstream's numbers back, keeps its data, and runs what it lacks", () => {
    const db = fromOldNumbering();
    db.run("INSERT INTO customers (id, name) VALUES ('c1', 'Before')");
    db.run("INSERT INTO banks (id, name) VALUES ('b1', 'Bank')");
    const dates = Object.fromEntries(
      (
        db.query("SELECT name, applied_at FROM schema_migrations").all() as {
          name: string;
          applied_at: string;
        }[]
      ).map((r) => [r.name, r.applied_at]),
    );
    // Upstream's 36, which the old numbering had not reached.
    expect(columns(db, "users")).not.toContain("session_version");

    migrate(db);

    expect(upstreamLedger(db)).toEqual(MIGRATIONS.map(({ version, name }) => ({ version, name })));
    expect(forkLedger(db)).toEqual(FORK_MIGRATIONS.map((m) => m.name));
    // When each one ran stays as it was.
    const kept = [
      ...(db.query("SELECT name, applied_at FROM schema_migrations WHERE version <= 35").all() as {
        name: string;
        applied_at: string;
      }[]),
      ...(db.query("SELECT name, applied_at FROM fork_migrations").all() as {
        name: string;
        applied_at: string;
      }[]),
    ];
    expect(kept).toHaveLength(39);
    for (const row of kept) expect([row.name, row.applied_at]).toEqual([row.name, dates[row.name]]);
    expect(columns(db, "users")).toContain("session_version");
    expect(db.query("SELECT name FROM customers").all()).toEqual([{ name: "Before" }]);
    expect(db.query("SELECT name FROM banks").all()).toEqual([{ name: "Bank" }]);

    const after = [upstreamLedger(db), forkLedger(db)];
    migrate(db);
    expect([upstreamLedger(db), forkLedger(db)]).toEqual(after);
    db.close();
  });

  test("with a migration nobody knows is left exactly as it was", () => {
    const db = fromOldNumbering();
    db.run("INSERT INTO schema_migrations (version, name) VALUES (40, 'from_somewhere_else')");
    const before = upstreamLedger(db);
    expect(() => migrate(db)).toThrow("from_somewhere_else");
    expect(upstreamLedger(db)).toEqual(before);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'fork_migrations'").get()).toBeNull();
    db.close();
  });
});
