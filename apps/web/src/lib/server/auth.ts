import { randomBytes, timingSafeEqual, createHash } from "node:crypto";

import {
  hashPassword,
  newSalt,
  validEmail,
  validPassword,
} from "./credentials.ts";
import { getDatabase } from "./database.ts";

export { validEmail, validPassword } from "./credentials.ts";
export { getDatabase } from "./database.ts";

type Role = "admin" | "agent" | "revoked";
export interface User {
  id: number;
  email: string;
  role: Role;
}

type StoredUser = User & { password_hash: string; salt: string };
type StaffAccount = User & { slackUserId: string; slackWorkspace: string };

const sessionDuration = 60 * 60 * 24 * 7;
const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const validSlackIdentity = (workspace: string, slackUserId: string) =>
  /^T[A-Z0-9]+$/u.test(workspace) && /^[UW][A-Z0-9]+$/u.test(slackUserId);

export const authenticate = (email: string, password: string): User | null => {
  if (!validEmail(email) || !validPassword(password)) {
    return null;
  }
  const user = getDatabase()
    .prepare("SELECT * FROM users WHERE email = ?")
    .get(email) as StoredUser | undefined;
  if (!user) {
    return null;
  }
  const hash = Buffer.from(hashPassword(password, user.salt), "hex");
  if (
    !timingSafeEqual(hash, Buffer.from(user.password_hash, "hex")) ||
    user.role === "revoked"
  ) {
    return null;
  }
  return { email: user.email, id: user.id, role: user.role };
};

export const getUser = (token: string | undefined): User | null => {
  if (!token || !/^[a-f0-9]{64}$/u.test(token)) {
    return null;
  }
  const user = getDatabase()
    .prepare(`
    SELECT users.id, users.email, users.role FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE token_hash = ? AND expires_at > ? AND users.role != 'revoked'
  `)
    .get(hashToken(token), Math.floor(Date.now() / 1000)) as User | undefined;
  return user ?? null;
};

export const startSession = (user: User): string => {
  getDatabase()
    .prepare("DELETE FROM sessions WHERE expires_at <= ?")
    .run(Math.floor(Date.now() / 1000));
  const token = randomBytes(32).toString("hex");
  getDatabase()
    .prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
    )
    .run(
      hashToken(token),
      user.id,
      Math.floor(Date.now() / 1000) + sessionDuration
    );
  return token;
};

export const endSession = (token: string | undefined) => {
  if (token && /^[a-f0-9]{64}$/u.test(token)) {
    getDatabase()
      .prepare("DELETE FROM sessions WHERE token_hash = ?")
      .run(hashToken(token));
  }
};

export const cookie = {
  name: "helpdesk_session",
  options: {
    httpOnly: true,
    maxAge: sessionDuration,
    path: "/",
    sameSite: "lax",
  },
} as const;

export const listUsers = (): StaffAccount[] =>
  getDatabase()
    .prepare(`
      SELECT users.id, users.email, users.role,
        COALESCE(slack_identities.workspace, '') AS slackWorkspace,
        COALESCE(slack_identities.slack_user_id, '') AS slackUserId
      FROM users LEFT JOIN slack_identities ON slack_identities.user_id = users.id
      ORDER BY users.email
    `)
    .all() as unknown as StaffAccount[];

export const setSlackIdentity = (
  userId: number,
  workspace: string,
  slackUserId: string
): boolean => {
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    ((workspace || slackUserId) && !validSlackIdentity(workspace, slackUserId))
  ) {
    return false;
  }
  const db = getDatabase();
  if (!workspace && !slackUserId) {
    if (
      !db
        .prepare(
          "SELECT id FROM users WHERE id = ? AND role IN ('admin', 'agent')"
        )
        .get(userId)
    ) {
      return false;
    }
    db.prepare("DELETE FROM slack_identities WHERE user_id = ?").run(userId);
    return true;
  }
  return (
    db
      .prepare(`
      INSERT INTO slack_identities (user_id, workspace, slack_user_id)
      SELECT users.id, ?, ? FROM users
      WHERE users.id = ? AND users.role IN ('admin', 'agent')
        AND NOT EXISTS (
          SELECT 1 FROM slack_identities
          WHERE workspace = ? AND slack_user_id = ? AND user_id != users.id
        )
      ON CONFLICT(user_id) DO UPDATE SET
        workspace = excluded.workspace, slack_user_id = excluded.slack_user_id
    `)
      .run(workspace, slackUserId, userId, workspace, slackUserId).changes === 1
  );
};

export const createAgent = (email: string, password: string): boolean => {
  if (!validEmail(email) || !validPassword(password)) {
    return false;
  }
  const salt = newSalt();
  const result = getDatabase()
    .prepare(`
    INSERT INTO users (email, password_hash, salt, role) VALUES (?, ?, ?, 'agent')
    ON CONFLICT(email) DO NOTHING
  `)
    .run(email, hashPassword(password, salt), salt);
  return result.changes === 1;
};

export const changeAgentRole = (
  email: string,
  role: "agent" | "revoked"
): boolean => {
  getDatabase().exec("BEGIN IMMEDIATE");
  try {
    const result = getDatabase()
      .prepare(
        "UPDATE users SET role = ? WHERE email = ? AND role IN ('agent', 'revoked') AND role != ?"
      )
      .run(role, email, role);
    if (result.changes && role === "revoked") {
      getDatabase()
        .prepare(
          "DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)"
        )
        .run(email);
    }
    getDatabase().exec("COMMIT");
    return result.changes === 1;
  } catch (error) {
    getDatabase().exec("ROLLBACK");
    throw error;
  }
};
