const KNOWN_REJECTIONS = new Set([
  "channel_not_found",
  "invalid_auth",
  "missing_scope",
  "not_in_channel",
  "no_text",
  "rate_limited",
  "ratelimited",
]);
const SLACK_TIMESTAMP = /^\d+\.\d+$/u;

export const postThreadReply = async (
  token: string,
  kind: "automated" | "staff",
  {
    channel,
    threadTs,
    body,
  }: { channel: string; threadTs: string; body: string }
): Promise<{ error: string } | { ts: string } | null> => {
  const response = await fetch(
    process.env.SLACK_API_URL ?? "https://slack.com/api/chat.postMessage",
    {
      body: JSON.stringify({
        channel,
        text: body,
        thread_ts: threadTs,
        unfurl_links: false,
        ...(kind === "automated"
          ? { mrkdwn: false, parse: "none", unfurl_media: false }
          : {}),
      }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (response.status === 429) {
    return { error: "rate_limited" };
  }
  if (!response.ok) {
    return null;
  }
  const result: unknown = await response.json();
  if (typeof result !== "object" || result === null || !("ok" in result)) {
    return null;
  }
  if (result.ok !== true) {
    const code =
      "error" in result && typeof result.error === "string"
        ? result.error
        : "unknown_error";
    if (!KNOWN_REJECTIONS.has(code)) {
      return null;
    }
    return { error: code };
  }
  if (
    !("channel" in result) ||
    result.channel !== channel ||
    !("ts" in result) ||
    typeof result.ts !== "string" ||
    !SLACK_TIMESTAMP.test(result.ts) ||
    (kind === "automated" &&
      (Number(result.ts) <= 0 ||
        Number.isNaN(new Date(Number(result.ts) * 1000).getTime())))
  ) {
    return null;
  }
  return { ts: result.ts };
};
