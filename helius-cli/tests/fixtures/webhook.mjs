// Preload into the real CLI. Serves one webhook. Like the API, it leaves the
// addresses out of the list and rejects a write missing any required field.
// Unlike the API, it echoes the auth header, to test that the CLI never prints it.
// With FIXTURE_ERROR_STATUS set, every write fails with that status and echoes
// the auth header in the error, whole and without its scheme. Logs each webhook request.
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
  const { pathname } = new URL(url);
  if (!/\/v0\/webhooks(\/wh-1)?$/.test(pathname)) throw new Error("offline (test)");
  const sent = body && JSON.parse(body);
  process.stderr.write(`fixture: ${JSON.stringify({ method, body: sent })}\n`);
  if (method === "GET" && pathname.endsWith("/webhooks")) {
    return Response.json([{ ...webhook, accountAddresses: undefined }]);
  }
  if (method !== "GET" && required.some((field) => !sent[field])) {
    return Response.json({ message: "missing field", statusCode: 400 }, { status: 400 });
  }
  const errorStatus = Number(process.env.FIXTURE_ERROR_STATUS);
  if (method !== "GET" && errorStatus) {
    return Response.json({ message: `bad authHeader: ${sent.authHeader}, credential: ${sent.authHeader.replace("Bearer ", "")}` }, { status: errorStatus });
  }
  return Response.json({ ...webhook, ...sent });
};
