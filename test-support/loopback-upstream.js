const localFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (target.origin === `http://127.0.0.1:${process.env.AERIAL_TEST_GATEWAY_PORT}`) {
    return localFetch(url, { ...init, redirect: "error" });
  }
  if (target.pathname === "/copilot_internal/v2/token") return Response.json({ token: "gateway-upstream-fixture" });
  if (target.pathname === "/models") {
    return Response.json({ data: [{
      id: "gpt-loopback", supported_endpoints: ["/responses"],
      capabilities: { supports: { reasoning_effort: ["high"] } }
    }] });
  }
  if (target.pathname === "/responses" && process.argv.includes("start")) {
    const payload = JSON.parse(Buffer.from(init.body).toString("utf8"));
    if (payload.stream) return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    return Response.json({ object: "response", model: payload.model, status: "completed", output: [],
      usage: { input_tokens: 8, input_tokens_details: { cached_tokens: 5 } } });
  }
  throw new Error(`Unexpected request in loopback fixture: ${target.pathname}`);
};
