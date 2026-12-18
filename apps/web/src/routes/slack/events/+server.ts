import { processSlackEvent } from "$lib/server/slack-intake";
import { verifySlackSignature } from "$lib/server/slack-message";
import { json } from "@sveltejs/kit";

import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request }) => {
  const rawBody = await request.text();
  if (
    !verifySlackSignature(
      rawBody,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature")
    )
  ) {
    return json({ error: "Invalid Slack signature." }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid Slack event payload." }, { status: 400 });
  }
  if (
    typeof payload === "object" &&
    payload !== null &&
    "type" in payload &&
    payload.type === "url_verification"
  ) {
    return json({
      challenge:
        "challenge" in payload && typeof payload.challenge === "string"
          ? payload.challenge
          : "",
    });
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("type" in payload) ||
    payload.type !== "event_callback"
  ) {
    return json({ accepted: false });
  }
  try {
    const { body, status } = await processSlackEvent(payload);
    return json(body, { status });
  } catch {
    return json({ error: "Unable to process Slack event." }, { status: 500 });
  }
};
