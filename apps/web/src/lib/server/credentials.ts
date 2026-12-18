import { randomBytes, scryptSync } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const hashPassword = (password: string, salt: string) =>
  scryptSync(password, salt, 64).toString("hex");
export const newSalt = () => randomBytes(16).toString("hex");
export const validEmail = (email: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) && email.length <= 254;
export const validPassword = (password: string) =>
  password.length >= 12 && password.length <= 128;

export const provisionAdmin = (db: DatabaseSync) => {
  if (!db.prepare("SELECT id FROM users WHERE role = ? LIMIT 1").get("admin")) {
    const email = process.env.HELPDESK_ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.HELPDESK_ADMIN_PASSWORD;
    if (!(email && validEmail(email) && password && validPassword(password))) {
      throw new Error(
        "Set HELPDESK_ADMIN_EMAIL and HELPDESK_ADMIN_PASSWORD (12-128 characters) to create the first admin."
      );
    }
    const salt = newSalt();
    db.prepare(
      "INSERT INTO users (email, password_hash, salt, role) VALUES (?, ?, ?, ?)"
    ).run(email, hashPassword(password, salt), salt, "admin");
  }
};
