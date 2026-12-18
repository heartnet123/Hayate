import { DatabaseSync } from "node:sqlite";

import { provisionAdmin } from "./credentials.ts";

let database: DatabaseSync | undefined;

const initializeSchema = (db: DatabaseSync) => {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'agent', 'revoked'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS slack_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      workspace TEXT NOT NULL,
      channel TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS slack_identities (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      workspace TEXT NOT NULL,
      slack_user_id TEXT NOT NULL,
      UNIQUE(workspace, slack_user_id)
    );
    CREATE TABLE IF NOT EXISTS slack_requests (
      id INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL,
      channel TEXT NOT NULL,
      thread_ts TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      UNIQUE(workspace, channel, thread_ts)
    );
    CREATE TABLE IF NOT EXISTS slack_messages (
      id INTEGER PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES slack_requests(id),
      event_id TEXT NOT NULL UNIQUE,
      message_ts TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      body TEXT NOT NULL,
      official_agent_id INTEGER REFERENCES users(id),
      UNIQUE(request_id, message_ts)
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY,
      request_id INTEGER NOT NULL UNIQUE REFERENCES slack_requests(id),
      assignee_id INTEGER REFERENCES users(id),
      reason TEXT NOT NULL,
      slack_error TEXT NOT NULL DEFAULT '',
      assigned_at REAL
    );
    CREATE TABLE IF NOT EXISTS slack_fallback_deliveries (
      ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id),
      body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
      status TEXT NOT NULL CHECK (status IN ('sending', 'failed', 'uncertain', 'sent')),
      error TEXT NOT NULL DEFAULT '',
      dispatch_claimed_at TEXT,
      slack_ts TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      CHECK ((status = 'sent' AND slack_ts IS NOT NULL AND length(slack_ts) > 0
        AND sent_at IS NOT NULL AND length(sent_at) > 0)
        OR (status <> 'sent' AND slack_ts IS NULL AND sent_at IS NULL))
    );
    CREATE TABLE IF NOT EXISTS official_replies (
      ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id),
      agent_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('sending', 'failed', 'uncertain', 'sent')),
      slack_ts TEXT,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS internal_notes (
      id INTEGER PRIMARY KEY,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id),
      author_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    const messageSchema = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'slack_messages'"
      )
      .get() as { sql: string };
    if (messageSchema.sql.includes("UNIQUE(request_id, user_id, body)")) {
      db.exec(`
        CREATE TABLE slack_messages_new (
          id INTEGER PRIMARY KEY,
          request_id INTEGER NOT NULL REFERENCES slack_requests(id),
          event_id TEXT NOT NULL UNIQUE,
          message_ts TEXT NOT NULL,
          user_id TEXT NOT NULL,
          user_name TEXT NOT NULL,
          body TEXT NOT NULL,
          official_agent_id INTEGER REFERENCES users(id),
          UNIQUE(request_id, message_ts)
        );
        INSERT INTO slack_messages_new (id, request_id, event_id, message_ts, user_id, user_name, body)
          SELECT id, request_id, event_id, message_ts, user_id, user_name, body FROM slack_messages;
        DROP TABLE slack_messages;
        ALTER TABLE slack_messages_new RENAME TO slack_messages;
      `);
    }
    if (
      !db
        .prepare("PRAGMA table_info(slack_messages)")
        .all()
        .some((column) => column.name === "official_agent_id")
    ) {
      db.exec(
        "ALTER TABLE slack_messages ADD COLUMN official_agent_id INTEGER REFERENCES users(id)"
      );
    }
    if (
      !db
        .prepare("PRAGMA table_info(tickets)")
        .all()
        .some((column) => column.name === "assigned_at")
    ) {
      db.exec("ALTER TABLE tickets ADD COLUMN assigned_at REAL");
    }
    db.exec(`
      UPDATE tickets SET assigned_at = unixepoch('now', 'subsec')
        WHERE assignee_id IS NOT NULL AND assigned_at IS NULL;
      CREATE TRIGGER IF NOT EXISTS ticket_assignment_time
      AFTER UPDATE OF assignee_id ON tickets
      WHEN OLD.assignee_id IS NOT NEW.assignee_id
      BEGIN
        UPDATE tickets SET assigned_at = CASE WHEN NEW.assignee_id IS NULL
          THEN NULL ELSE unixepoch('now', 'subsec') END WHERE id = NEW.id;
      END;
      COMMIT;
    `);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
};

export const getDatabase = (): DatabaseSync => {
  if (database) {
    return database;
  }
  if (process.env.NODE_ENV === "production" && !process.env.HELPDESK_DB_PATH) {
    throw new Error(
      "Set HELPDESK_DB_PATH to a persistent directory for production."
    );
  }
  const db = new DatabaseSync(process.env.HELPDESK_DB_PATH ?? "local.db");
  const busyTimeoutMs = 5000;
  const walRetryDelayMs = 50;
  const walDeadline = performance.now() + busyTimeoutMs;
  const walWait = new Int32Array(new SharedArrayBuffer(4));
  // Concurrent cold starts can report primary or extended SQLITE_BUSY before WAL is enabled.
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      break;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        Number(Reflect.get(error, "errcode")) % 256 !== 5 ||
        performance.now() >= walDeadline
      ) {
        db.close();
        throw error;
      }
      Atomics.wait(walWait, 0, 0, walRetryDelayMs);
    }
  }
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  initializeSchema(db);
  provisionAdmin(db);
  database = db;
  return db;
};
