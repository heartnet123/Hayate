import { getDatabase } from "./database";
import { postThreadReply } from "./slack-transport";

interface SendResult {
  status: "sent" | "failed" | "uncertain" | "forbidden" | "conflict";
  message: string;
}

export const sendOfficialReply = async (
  ticketId: number,
  agentId: number,
  body: string
): Promise<SendResult> => {
  const db = getDatabase();
  const ticket = db
    .prepare(`
    SELECT tickets.assignee_id AS assigneeId, slack_requests.channel, slack_requests.thread_ts AS threadTs
    FROM tickets JOIN slack_requests ON slack_requests.id = tickets.request_id
    WHERE tickets.id = ?
  `)
    .get(ticketId);
  if (ticket?.assigneeId !== agentId) {
    return {
      message: "Only the current assignee can send this reply.",
      status: "forbidden",
    };
  }
  const reserved =
    db
      .prepare(`
    INSERT INTO official_replies (ticket_id, agent_id, body, status, slack_ts, error)
    VALUES (?, ?, ?, 'sending', NULL, '')
    ON CONFLICT(ticket_id) DO UPDATE SET agent_id = excluded.agent_id, body = excluded.body,
      status = 'sending', slack_ts = NULL, error = '' WHERE official_replies.status = 'failed'
  `)
      .run(ticketId, agentId, body).changes === 1;
  if (!reserved) {
    return {
      message:
        "Reply already sent or delivery is uncertain. Do not resend until reconciled.",
      status: "conflict",
    };
  }
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    db.prepare(
      "UPDATE official_replies SET status = 'failed', error = 'Slack bot token not configured.' WHERE ticket_id = ?"
    ).run(ticketId);
    return {
      message:
        "Slack bot token not configured. Draft saved; retry after configuration.",
      status: "failed",
    };
  }

  try {
    const result = await postThreadReply(token, "staff", {
      body,
      channel: String(ticket.channel),
      threadTs: String(ticket.threadTs),
    });
    if (!result) {
      throw new Error("Slack delivery was not confirmed.");
    }
    if ("error" in result) {
      db.prepare(
        "UPDATE official_replies SET status = 'failed', error = ? WHERE ticket_id = ?"
      ).run(`Slack rejected reply: ${result.error}`, ticketId);
      return {
        message: "Slack rejected the reply. Draft saved; retry when ready.",
        status: "failed",
      };
    }
    db.prepare(
      "UPDATE official_replies SET status = 'sent', slack_ts = ? WHERE ticket_id = ?"
    ).run(result.ts, ticketId);
    return { message: "Official reply delivered to Slack.", status: "sent" };
  } catch {
    db.prepare(
      "UPDATE official_replies SET status = 'uncertain', error = 'Delivery not confirmed; do not retry automatically.' WHERE ticket_id = ? AND status = 'sending'"
    ).run(ticketId);
    return {
      message:
        "Delivery not confirmed. Draft saved; check Slack before trying again.",
      status: "uncertain",
    };
  }
};
