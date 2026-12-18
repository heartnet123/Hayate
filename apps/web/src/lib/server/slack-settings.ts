import { getDatabase } from "./database";

export const validSlackWorkspace = (workspace: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}(?:\.slack\.com)?$/u.test(workspace);
export const validSlackChannel = (channel: string) =>
  /^(?:#[a-z0-9][a-z0-9_-]{1,79}|[CG][A-Z0-9]{8,})$/u.test(channel);

export const getSlackSettings = () => {
  const db = getDatabase();
  const row = db
    .prepare("SELECT workspace, channel FROM slack_settings WHERE id = 1")
    .get() as { channel: string; workspace: string } | undefined;
  const errorRow = db
    .prepare(
      "SELECT slack_error FROM tickets WHERE slack_error != '' ORDER BY id DESC LIMIT 1"
    )
    .get() as { slack_error: string } | undefined;
  return {
    channel: row?.channel ?? "#it-support",
    lastError: errorRow?.slack_error ?? "",
    workspace: row?.workspace ?? "",
  };
};

export const saveSlackSettings = (workspace: string, channel: string) =>
  getDatabase()
    .prepare(
      "INSERT INTO slack_settings (id, workspace, channel) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET workspace = excluded.workspace, channel = excluded.channel"
    )
    .run(workspace, channel);
