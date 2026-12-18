import { ensureAiAnswerSchema, matchApprovedSop } from "$lib/server/ai-answers";
import { getDatabase } from "$lib/server/database";

import { postThreadReply } from "./slack-transport";

interface DeliveryResult {
  readonly queued: boolean;
  readonly status: "failed" | "sent" | "uncertain";
}

interface ReservedAnswer {
  readonly body: string;
  readonly channel: string;
  readonly initialBody: string;
  readonly status: string;
  readonly threadTs: string;
  readonly versionId: number;
}

const queueFailure = (
  requestId: number,
  status: "failed" | "uncertain",
  deliveryError: string
): DeliveryResult => {
  const database = getDatabase();
  database.exec("BEGIN IMMEDIATE");
  try {
    const updated = database
      .prepare(
        "UPDATE ai_answers SET status = ?, error = ?, slack_ts = NULL, sent_at = NULL WHERE request_id = ? AND status = 'sending'"
      )
      .run(status, deliveryError, requestId);
    if (updated.changes === 1) {
      database
        .prepare(
          `INSERT INTO tickets (request_id, assignee_id, reason, slack_error)
           VALUES (?, NULL, 'AI answer delivery requires staff review.', ?)
           ON CONFLICT(request_id) DO UPDATE SET slack_error = excluded.slack_error`
        )
        .run(requestId, deliveryError);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return { queued: true, status };
};

const reservedAnswer = (requestId: number): ReservedAnswer | null => {
  const row = getDatabase()
    .prepare(`
      SELECT ai_answers.version_id AS versionId, ai_answers.body,
        ai_answers.status, slack_requests.channel,
        slack_requests.thread_ts AS threadTs,
        initial_message.body AS initialBody
      FROM ai_answers
      JOIN slack_requests ON slack_requests.id = ai_answers.request_id
      JOIN slack_messages AS initial_message ON initial_message.id = (
        SELECT id FROM slack_messages WHERE request_id = ai_answers.request_id
        ORDER BY id ASC LIMIT 1
      )
      WHERE ai_answers.request_id = ?
    `)
    .get(requestId);
  if (!row) {
    return null;
  }
  return {
    body: String(row.body),
    channel: String(row.channel),
    initialBody: String(row.initialBody),
    status: String(row.status),
    threadTs: String(row.threadTs),
    versionId: Number(row.versionId),
  };
};

const persistFallbackResult = (
  ticketId: number,
  previousError: string,
  status: DeliveryResult["status"],
  error: string,
  slackTs: string | null = null
): DeliveryResult => {
  const database = getDatabase();
  database.exec("BEGIN IMMEDIATE");
  try {
    const updated = database
      .prepare(
        `UPDATE slack_fallback_deliveries SET status = ?, error = ?, slack_ts = ?,
          sent_at = CASE WHEN ? = 'sent' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END
         WHERE ticket_id = ? AND status = 'sending'`
      )
      .run(status, error, slackTs, status, ticketId);
    if (updated.changes === 1) {
      database
        .prepare(
          "UPDATE tickets SET slack_error = ? WHERE id = ? AND slack_error = ?"
        )
        .run(error, ticketId, previousError);
    }
    database.exec("COMMIT");
    return {
      queued: true,
      status: updated.changes === 1 ? status : "uncertain",
    };
  } catch (persistenceError) {
    database.exec("ROLLBACK");
    throw persistenceError;
  }
};

export const deliverFallbackNotice = async (
  requestId: number
): Promise<DeliveryResult> => {
  const database = getDatabase();
  const notice = database
    .prepare(
      `SELECT slack_fallback_deliveries.ticket_id AS ticketId, slack_fallback_deliveries.body,
        slack_fallback_deliveries.status, slack_fallback_deliveries.error,
        slack_requests.channel, slack_requests.thread_ts AS threadTs
       FROM slack_fallback_deliveries
       JOIN tickets ON tickets.id = slack_fallback_deliveries.ticket_id
       JOIN slack_requests ON slack_requests.id = tickets.request_id
       WHERE tickets.request_id = ?`
    )
    .get(requestId);
  if (!notice || notice.status !== "sending") {
    return {
      queued: true,
      status: notice?.status === "sent" ? "sent" : "uncertain",
    };
  }
  const ticketId = Number(notice.ticketId);
  const claimed = database
    .prepare(
      `UPDATE slack_fallback_deliveries SET dispatch_claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE ticket_id = ? AND status = 'sending' AND dispatch_claimed_at IS NULL`
    )
    .run(ticketId);
  if (claimed.changes !== 1) {
    return { queued: true, status: "uncertain" };
  }
  const previousError = String(notice.error);
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    return persistFallbackResult(
      ticketId,
      previousError,
      "failed",
      "Slack bot token not configured."
    );
  }
  try {
    const acknowledgement = await postThreadReply(token, "automated", {
      body: String(notice.body),
      channel: String(notice.channel),
      threadTs: String(notice.threadTs),
    });
    if (acknowledgement !== null) {
      if ("error" in acknowledgement) {
        return persistFallbackResult(
          ticketId,
          previousError,
          "failed",
          `Slack rejected fallback notification: ${acknowledgement.error}`
        );
      }
      return persistFallbackResult(
        ticketId,
        previousError,
        "sent",
        "",
        acknowledgement.ts
      );
    }
  } catch {
    // Slack may have accepted the notice; never release its dispatch claim.
  }
  return persistFallbackResult(
    ticketId,
    previousError,
    "uncertain",
    "Fallback notification not confirmed; do not retry automatically."
  );
};

export const deliverAiAnswer = async (
  requestId: number
): Promise<DeliveryResult> => {
  ensureAiAnswerSchema();
  const answer = reservedAnswer(requestId);
  if (answer === null || answer.status !== "sending") {
    return { queued: false, status: "uncertain" };
  }
  // Slack can accept an answer before we crash. Expiring the claim could send it twice.
  const claimed = getDatabase()
    .prepare(
      "UPDATE ai_answers SET dispatch_claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE request_id = ? AND status = 'sending' AND dispatch_claimed_at IS NULL"
    )
    .run(requestId);
  if (claimed.changes !== 1) {
    return { queued: false, status: "uncertain" };
  }
  const eligible = matchApprovedSop(answer.initialBody);
  if (eligible === null || eligible.versionId !== answer.versionId) {
    return queueFailure(requestId, "failed", "eligibility_changed");
  }
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    return queueFailure(requestId, "failed", "Slack bot token not configured.");
  }
  try {
    const acknowledgement = await postThreadReply(token, "automated", answer);
    if (acknowledgement === null) {
      return queueFailure(
        requestId,
        "uncertain",
        "Delivery not confirmed; do not retry automatically."
      );
    }
    if ("error" in acknowledgement) {
      return queueFailure(
        requestId,
        "failed",
        `Slack rejected answer: ${acknowledgement.error}`
      );
    }
    getDatabase()
      .prepare(
        "UPDATE ai_answers SET status = 'sent', error = '', slack_ts = ?, sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE request_id = ? AND status = 'sending'"
      )
      .run(acknowledgement.ts, requestId);
    return { queued: false, status: "sent" };
  } catch {
    return queueFailure(
      requestId,
      "uncertain",
      "Delivery not confirmed; do not retry automatically."
    );
  }
};
