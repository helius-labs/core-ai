// Preload into the real CLI. Only the two requests needed for creation succeed.
const projectId = "proj-1";
const projects = process.env.HELIUS_API_URL + "/projects";
globalThis.fetch = async (url, { method = "GET" } = {}) => {
  if (method === "GET" && String(url) === projects) {
    return Response.json([{ id: projectId }]);
  }
  if (method === "POST" && String(url) === projects + "/" + projectId + "/api-tokens") {
    process.stderr.write("fixture: created token\n");
    return Response.json({
      projectId,
      apiTokenID: "tok-1",
      apiTokenSecret: "hts_offline_fixture",
      status: "active",
    });
  }
  throw new Error("offline (test)");
};
