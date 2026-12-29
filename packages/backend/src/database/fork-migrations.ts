import type { Database } from "bun:sqlite";
import { migrateBanking } from "./banking-migration";

// The fork's own schema changes. They are kept by name in `fork_migrations`
// and run after upstream's, so they take no number in upstream's list: a
// migration upstream adds can never collide with one of these, and upstream's
// list and its tests merge in unchanged.
//
// A new one goes at the end, with a name no other has. It runs on a database
// that has every upstream migration, on every start until it has succeeded,
// so it has to be safe to run after any of them.

interface ForkMigration {
  name: string;
  up: (db: Database) => void;
}

const hasTable = (db: Database, name: string) =>
  !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

const hasColumn = (db: Database, table: string, column: string) =>
  !!db.query("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);

export const FORK_MIGRATIONS: ForkMigration[] = [
  { name: "banking_and_invoice_deliveries", up: migrateBanking },
  {
    name: "remove_contact_roles",
    up: (db) => {
      if (hasColumn(db, "contacts", "role")) db.exec("ALTER TABLE contacts DROP COLUMN role");
    },
  },
  {
    name: "drop_einvoicing",
    up: (db) => {
      // E-invoicing (XRechnung/ZUGFeRD/PEPPOL/France) was removed. Drop the
      // schema upstream's versions 18, 24 and 25 added, and its settings rows.
      // Children first: einvoice_transmissions references einvoice_documents.
      db.exec(`
        DROP TABLE IF EXISTS einvoice_transmission_attempts;
        DROP TABLE IF EXISTS einvoice_transmissions;
        DROP TABLE IF EXISTS einvoice_webhook_events;
        DROP TABLE IF EXISTS peppol_participants;
        DROP TABLE IF EXISTS einvoice_inbox;
        DROP TABLE IF EXISTS einvoice_documents;
      `);
      for (const column of [
        "einvoice_format",
        "leitweg_id",
        "einvoice_receiver_id",
        "einvoice_receiver_scheme",
        "tax_number",
        "peppol_checked_at",
        "peppol_reachable",
        "siren",
        "siret",
        "france_checked_at",
        "france_reachable",
      ]) {
        if (hasColumn(db, "customers", column)) {
          db.exec(`ALTER TABLE customers DROP COLUMN ${column}`);
        }
      }
      db.run(
        `DELETE FROM settings WHERE key LIKE 'einvoice\\_%' ESCAPE '\\'
           OR key LIKE 'peppol\\_%' ESCAPE '\\'
           OR key LIKE 'france\\_%' ESCAPE '\\'
           OR key IN ('company_peppol_id', 'company_peppol_scheme', 'default_xml_profile',
                      'pdf_embed_xml', 'company_street', 'company_city',
                      'company_postal_code', 'company_tax_number')`,
      );
    },
  },
  {
    name: "recurring_service_period",
    up: (db) => {
      // Which service period each generated invoice states: none, the period
      // before the run date (in arrears) or the one starting on it (in
      // advance). Existing schedules keep stating none.
      if (!hasColumn(db, "recurring_invoices", "service_period_mode")) {
        db.exec(
          "ALTER TABLE recurring_invoices ADD COLUMN service_period_mode TEXT NOT NULL DEFAULT 'none'",
        );
      }
    },
  },
];

const LEDGER = `
  CREATE TABLE IF NOT EXISTS fork_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

export function runForkMigrations(db: Database): void {
  // Only a database made by hand, as some of upstream's tests make, lacks these.
  if (!["invoices", "settings", "recurring_invoices"].every((table) => hasTable(db, table))) {
    return;
  }
  db.exec(LEDGER);
  const applied = new Set(
    (db.query("SELECT name FROM fork_migrations").all() as { name: string }[]).map((r) => r.name),
  );
  for (const migration of FORK_MIGRATIONS) {
    if (applied.has(migration.name)) continue;
    db.transaction(() => {
      migration.up(db);
      db.run("INSERT INTO fork_migrations (name) VALUES (?)", [migration.name]);
    })();
  }
}

/**
 * Until 2026-12 the fork's migrations had numbers of their own in upstream's
 * list (33, 34, 38 and 39), which moved every upstream migration after them
 * up. A database from then has its list of applied migrations rewritten once:
 * the fork's go to `fork_migrations`, upstream's get upstream's numbers back.
 * Nothing but the two lists changes, and both change together or not at all.
 */
export function renumberForkLedger(
  db: Database,
  upstream: readonly { version: number; name: string }[],
): void {
  if (!hasTable(db, "schema_migrations")) return;
  // Upstream's 33 has another name, so only a database from then has this row.
  const fromThen = db
    .query("SELECT 1 FROM schema_migrations WHERE version = 33 AND name = ?")
    .get(FORK_MIGRATIONS[0].name);
  if (!fromThen) return;

  const versionOf = new Map(upstream.map((m) => [m.name, m.version]));
  const own = new Set(FORK_MIGRATIONS.map((m) => m.name));
  const rows = db
    .query("SELECT name, applied_at FROM schema_migrations ORDER BY version")
    .all() as { name: string; applied_at: string }[];
  db.transaction(() => {
    db.exec(LEDGER);
    db.exec("DELETE FROM schema_migrations");
    for (const { name, applied_at } of rows) {
      if (own.has(name)) {
        db.run("INSERT INTO fork_migrations (name, applied_at) VALUES (?, ?)", [name, applied_at]);
        continue;
      }
      const version = versionOf.get(name);
      // Thrown inside the transaction, so the list stays as it was.
      if (!version) throw new Error(`Unknown migration "${name}" in schema_migrations`);
      db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [
        version,
        name,
        applied_at,
      ]);
    }
  })();
}
