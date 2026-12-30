// Preload into the real CLI. Serves one webhook and, like the API, rejects an
// update that is missing any required field. Logs each webhook request.
const webhook = {
  webhookID: "wh-1",
  webhookURL: "https://example.com/hook",
  webhookType: "raw",
  accountAddresses: ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"],
  transactionTypes: ["ANY"],
  active: true,
};
const required = ["webhookURL", "webhookType", "accountAddresses", "transactionTypes"];
globalThis.fetch = async (url, { method = "GET", body } = {}) => {
  if (!new URL(url).pathname.endsWith("/v0/webhooks/wh-1")) throw new Error("offline (test)");
  const update = body && JSON.parse(body);
  process.stderr.write(`fixture: ${JSON.stringify({ method, body: update })}\n`);
  if (method === "PUT" && required.some((field) => !update[field])) {
    return Response.json({ message: "missing field", statusCode: 400 }, { status: 400 });
  }
  return Response.json({ ...webhook, ...update, authHeader: undefined });
};
