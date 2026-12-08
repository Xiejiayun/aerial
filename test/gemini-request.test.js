import test from "node:test";
import assert from "node:assert/strict";
import { geminiToChat } from "../src/proxy/gemini-request.js";

const options = { model: "gemini-test" };
const request = (overrides = {}) => ({ contents: [{ parts: [{ text: "hello" }] }], ...overrides });
const declaration = (name = "read_file") => ({ name, parameters: { type: "OBJECT", properties: { path: { type: "STRING" } }, required: ["path"] } });
const call = (name, args, extra = {}) => ({ functionCall: { name, args, ...extra } });
const response = (name, value, extra = {}) => ({ functionResponse: { name, response: value, ...extra } });
const rejects = (payload, pattern) => assert.throws(() => geminiToChat(payload, options), (error) => {
  assert.equal(error.statusCode, 400);
  if (pattern) assert.match(error.message, pattern);
  return true;
});

test("maps system instructions, roles and streaming without mutating input", () => {
  const payload = request({
    systemInstruction: { role: "system", parts: [{ text: "Be clear." }, { text: "Use tools." }] },
    contents: [{ parts: [{ text: "hello" }, { text: " world" }] }, { role: "model", parts: [{ text: "Hi" }] }, { role: "user", parts: [{ text: "Continue" }] }]
  });
  const before = structuredClone(payload);
  assert.deepEqual(geminiToChat(payload, { ...options, stream: true }), {
    model: "gemini-test", stream: true, stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "Be clear.\nUse tools." },
      { role: "user", content: "hello world" },
      { role: "assistant", content: "Hi" },
      { role: "user", content: "Continue" }
    ]
  });
  assert.deepEqual(payload, before);
});

test("preserves text and inline image order and rejects hosted files or non-image media", () => {
  const payload = request({ contents: [{ parts: [{ text: "Describe" }, { inlineData: { mimeType: "image/png", data: "YWJj" } }, { text: "this" }] }] });
  assert.deepEqual(geminiToChat(payload, options).messages[0].content, [
    { type: "text", text: "Describe" },
    { type: "image_url", image_url: { url: "data:image/png;base64,YWJj" } },
    { type: "text", text: "this" }
  ]);
  rejects(request({ contents: [{ parts: [{ fileData: { fileUri: "gs://file", mimeType: "image/png" } }] }] }), /fileData/);
  rejects(request({ contents: [{ parts: [{ inlineData: { mimeType: "application/pdf", data: "YWJj" } }] }] }), /image/);
  rejects(request({ contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: "not base64" } }] }] }), /base64/);
});

test("accepts native bytes encodings and normalizes inline images to standard padded base64", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf5sAAAAASUVORK5CYII=";
  const urlSafe = png.replaceAll("+", "-").replaceAll("/", "_");
  for (const data of [png, png.replace(/=+$/, ""), urlSafe, urlSafe.replace(/=+$/, "")]) {
    const payload = request({ contents: [{ parts: [{ inlineData: { mimeType: "image/png", data } }] }] });
    const image = geminiToChat(payload, options).messages[0].content[0];
    assert.equal(image.image_url.url, `data:image/png;base64,${png}`);
    assert.equal(payload.contents[0].parts[0].inlineData.data, data, "normalization must not mutate the native payload");
  }
  for (const data of ["A", "AAAAA", "AA$A", "AA A", "AA=A", "=AAA", "AA=", "AAA==", "AAAA=", "A===", "===="]) {
    rejects(request({ contents: [{ parts: [{ inlineData: { mimeType: "image/png", data } }] }] }), /base64/);
  }
});

test("matches parallel and repeated same-name calls across multiple rounds", () => {
  const payload = request({ contents: [
    { role: "user", parts: [{ text: "Read files" }] },
    { role: "model", parts: [call("read_file", { path: "a" }), call("read_file", { path: "b" }), call("stat", { path: "c" }, { id: "known-id" })] },
    { role: "user", parts: [response("stat", { exists: true }, { id: "known-id" }), response("read_file", { text: "a" }), response("read_file", { text: "b" })] },
    { role: "model", parts: [{ text: "One more" }, call("read_file", { path: "d" })] },
    { role: "user", parts: [response("read_file", { text: "d" }), { text: "Summarize" }] }
  ] });
  const messages = geminiToChat(payload, options).messages;
  assert.deepEqual(messages[1].tool_calls.map((tool) => tool.id), ["call_gemini_0", "call_gemini_1", "known-id"]);
  assert.deepEqual(messages.slice(2, 5).map((tool) => tool.tool_call_id), ["known-id", "call_gemini_0", "call_gemini_1"]);
  assert.equal(messages[5].tool_calls[0].id, "call_gemini_2");
  assert.equal(messages[6].tool_call_id, "call_gemini_2");
  assert.deepEqual(messages[7], { role: "user", content: "Summarize" });
  assert.equal(messages[1].tool_calls[0].function.arguments, '{"path":"a"}');
});

test("explicit IDs disambiguate reordered same-name results and cannot collide with generated IDs", () => {
  const payload = request({ contents: [
    { role: "model", parts: [call("read_file", {}), call("read_file", {}, { id: "call_gemini_0" })] },
    { role: "user", parts: [response("read_file", { value: 2 }, { id: "call_gemini_0" }), response("read_file", { value: 1 })] }
  ] });
  const messages = geminiToChat(payload, options).messages;
  assert.deepEqual(messages[0].tool_calls.map((item) => item.id), ["call_gemini_1", "call_gemini_0"]);
  assert.equal(messages[1].tool_call_id, "call_gemini_0");
  assert.equal(messages[2].tool_call_id, "call_gemini_1");
});

test("preserves thought text and opaque function-call signatures on replay", () => {
  const payload = request({ contents: [
    { role: "model", parts: [{ text: "Inspect the file", thought: true }, { ...call("read_file", {}), thoughtSignature: "opaque-test-signature" }] },
    { role: "user", parts: [response("read_file", { text: "ok" })] }
  ] });
  const assistant = geminiToChat(payload, options).messages[0];
  assert.equal(assistant.reasoning_content, "Inspect the file");
  assert.deepEqual(assistant.tool_calls[0].extra_content, { google: { thought_signature: "opaque-test-signature" } });
});

test("accepts actual agy model-role function responses without creating another assistant turn", () => {
  const payload = request({ contents: [
    { role: "user", parts: [{ text: "Read the file" }] },
    { role: "model", parts: [{ ...call("read_file", { Path: "test.txt" }, { id: "agy-call" }), thoughtSignature: "synthetic-client-signature" }] },
    { role: "model", parts: [response("read_file", { output: "file contents" }, { id: "agy-call" })] }
  ] });
  assert.deepEqual(geminiToChat(payload, options).messages.map((message) => message.role), ["user", "assistant", "tool"]);
  const mixed = structuredClone(payload);
  mixed.contents[2].parts.push({ text: "another model statement" });
  rejects(mixed, /cannot be mixed/);
});

test("agy empty function response parts are equivalent to omitted parts across tool rounds", () => {
  const contents = [
    { role: "model", parts: [call("shell", {})] },
    { role: "model", parts: [response("shell", { output: "ok" })] },
    { role: "model", parts: [call("read_file", {})] },
    { role: "user", parts: [response("read_file", { error: "missing" })] }
  ];
  const expected = geminiToChat({ contents }, options);
  for (const index of [1, 3]) contents[index].parts[0].functionResponse.parts = [];
  assert.deepEqual(geminiToChat({ contents }, options), expected);
});

test("keeps parallel tool replies together and links ordered images to their call IDs and display names", () => {
  const image = (data, displayName) => ({ inlineData: { mimeType: "image/png", data, ...(displayName && { displayName }) } });
  const contents = [
    { role: "model", parts: [call("read_file", {}, { id: "first" }), call("read_file", {}, { id: "second" })] },
    { role: "model", parts: [response("read_file", { output: { $ref: "b.png" } }, { id: "second", parts: [image("_w", "b.png"), image("YQ")] })] },
    { role: "user", parts: [response("read_file", {}, { id: "first", parts: [image("Yg", "a.png")] }), { text: "Compare them" }] },
    { role: "model", parts: [call("stat", {})] },
    { role: "model", parts: [response("stat", { ok: true })] }
  ];
  const messages = geminiToChat({ contents }, options).messages;
  assert.deepEqual(messages.map(message => message.role), ["assistant", "tool", "tool", "user", "assistant", "tool"]);
  assert.deepEqual(messages[1], { role: "tool", tool_call_id: "second", content: '{"output":{"$ref":"b.png"}}' });
  assert.equal(messages[2].tool_call_id, "first");
  const parts = messages[3].content;
  assert.match(parts[0].text, /second.*b\.png/);
  assert.match(parts[2].text, /second/);
  assert.match(parts[4].text, /first.*a\.png/);
  assert.deepEqual([parts[1], parts[3], parts[5]].map(part => part.image_url.url), ["data:image/png;base64,/w==", "data:image/png;base64,YQ==", "data:image/png;base64,Yg=="]);
  assert.deepEqual(parts.slice(6), [{ type: "text", text: "Compare them" }]);
});

test("rejects malformed or unsupported tool attachments with an actionable field path", () => {
  const blob = { mimeType: "image/png", data: "YQ==" };
  for (const [parts, pattern] of [
    [null, /functionResponse\.parts must be an array/], [{}, /functionResponse\.parts must be an array/],
    [[{}], /parts\[0\]\.inlineData/], [[{ fileData: {} }], /parts\[0\]\.fileData/],
    [[{ inlineData: { ...blob, mimeType: "application/pdf" } }], /inlineData\.mimeType/],
    [[{ inlineData: { ...blob, data: "invalid!" } }], /inlineData\.data/],
    [[{ inlineData: { ...blob, displayName: 7 } }], /inlineData\.displayName/]
  ]) rejects({ contents: [{ role: "model", parts: [call("read_file", {})] }, { parts: [response("read_file", {}, { parts })] }] }, pattern);
});

test("rejects orphan, incomplete, duplicate and mismatched tool histories", () => {
  rejects(request({ contents: [{ parts: [response("read_file", {})] }] }), /unanswered/);
  rejects(request({ contents: [{ role: "model", parts: [call("read_file", {})] }] }), /response/);
  rejects(request({ contents: [{ role: "model", parts: [call("read_file", {})] }, { parts: [{ text: "Next" }] }] }), /pending/);
  rejects(request({ contents: [{ role: "model", parts: [call("read_file", {}, { id: "same" }), call("stat", {}, { id: "same" })] }] }), /unique/);
  rejects(request({ contents: [{ role: "model", parts: [call("read_file", {}, { id: "id" })] }, { parts: [response("stat", {}, { id: "id" })] }] }), /match/);
  rejects(request({ contents: [{ role: "user", parts: [call("read_file", {})] }] }), /role model/);
  rejects(request({ contents: [{ role: "model", parts: [response("read_file", {})] }] }), /unanswered/);
});

test("normalizes Gemini schemas only at schema positions, including nested nullable values", () => {
  const parameters = {
    type: "OBJECT", propertyOrdering: ["type", "value"], properties: {
      type: { type: "STRING", enum: ["OBJECT", "STRING"] },
      value: { type: "ARRAY", minItems: "1", items: { type: "INTEGER", nullable: true } },
      shape: { anyOf: [{ type: "OBJECT", properties: { key: { type: "BOOLEAN" } } }, { type: "NULL" }] }
    },
    default: { type: "OBJECT" }
  };
  const payload = request({ tools: [{ functionDeclarations: [{ name: "process", parameters }] }] });
  const before = structuredClone(payload);
  const result = geminiToChat(payload, options).tools[0].function.parameters;
  assert.equal(result.type, "object");
  assert.equal(result.propertyOrdering, undefined);
  assert.deepEqual(result.properties.type, { type: "string", enum: ["OBJECT", "STRING"] });
  assert.deepEqual(result.properties.value, { type: "array", minItems: 1, items: { anyOf: [{ type: "integer" }, { type: "null" }] } });
  assert.equal(result.properties.shape.anyOf[0].properties.key.type, "boolean");
  assert.deepEqual(result.default, { type: "OBJECT" });
  assert.deepEqual(payload, before);
});

test("accepts actual agy parametersJsonSchema and thinking defaults", () => {
  const parametersJsonSchema = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false, properties: { path: { type: "string" } }, required: ["path"] };
  const payload = request({
    tools: [{ functionDeclarations: [{ name: "read_file", description: "Read a file", parametersJsonSchema }] }],
    generationConfig: { maxOutputTokens: 65536, thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } }
  });
  const result = geminiToChat(payload, options);
  assert.deepEqual(result.tools[0].function.parameters, parametersJsonSchema);
  assert.equal(result.max_completion_tokens, 65536);
  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.includeThoughts, undefined);
  assert.equal(geminiToChat(request({ generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }), options).reasoning_effort, "none");
});

test("maps function calling modes and restricts declarations for allowed names", () => {
  const base = request({ tools: [{ functionDeclarations: [declaration(), declaration("stat")] }] });
  for (const [mode, choice] of [["AUTO", "auto"], ["NONE", "none"], ["ANY", "required"]]) {
    assert.equal(geminiToChat({ ...base, toolConfig: { functionCallingConfig: { mode } } }, options).tool_choice, choice);
  }
  const restricted = geminiToChat({ ...base, toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["stat"] } } }, options);
  assert.deepEqual(restricted.tools.map((tool) => tool.function.name), ["stat"]);
  assert.equal(restricted.tool_choice, "required");
  rejects({ ...base, toolConfig: { functionCallingConfig: { mode: "AUTO", allowedFunctionNames: ["stat"] } } }, /requires/);
  rejects({ ...base, toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["missing"] } } }, /declared/);
  rejects(request({ toolConfig: { functionCallingConfig: { mode: "ANY" } } }), /requires/);
});

test("maps generation parameters and JSON output", () => {
  const result = geminiToChat(request({ generationConfig: {
    maxOutputTokens: 100, temperature: 0, topP: 0.9, stopSequences: ["END"], candidateCount: 2,
    seed: -1, presencePenalty: 0.5, frequencyPenalty: -0.5, responseModalities: ["TEXT"],
    responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { value: { type: "STRING" } } },
    thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: false }
  } }), options);
  assert.equal(result.max_completion_tokens, 100);
  assert.equal(result.temperature, 0);
  assert.equal(result.top_p, 0.9);
  assert.deepEqual(result.stop, ["END"]);
  assert.equal(result.n, 2);
  assert.equal(result.seed, -1);
  assert.equal(result.presence_penalty, 0.5);
  assert.equal(result.frequency_penalty, -0.5);
  assert.equal(result.reasoning_effort, "high");
  assert.deepEqual(result.response_format, { type: "json_schema", json_schema: { name: "gemini_response", schema: { type: "object", properties: { value: { type: "string" } } } } });
  assert.deepEqual(geminiToChat(request({ generationConfig: { responseMimeType: "application/json" } }), options).response_format, { type: "json_object" });
});

test("maps thinking levels case-insensitively including agy XHIGH", () => {
  for (const level of ["minimal", "low", "medium", "high", "xhigh"]) {
    for (const thinkingLevel of [level, level.toUpperCase()]) {
      const payload = request({ generationConfig: { thinkingConfig: { thinkingLevel } } });
      assert.equal(geminiToChat(payload, options).reasoning_effort, level);
    }
  }
  rejects(request({ generationConfig: { thinkingConfig: { thinkingLevel: "unsupported" } } }), /thinkingLevel/);
});

test("rejects unsupported hosted tools, cache, safety overrides and generation features", () => {
  for (const name of ["googleSearch", "googleSearchRetrieval", "codeExecution", "urlContext"]) {
    rejects(request({ tools: [{ [name]: {} }] }), new RegExp(name));
  }
  rejects(request({ cachedContent: "cachedContents/example" }), /cachedContent/);
  rejects(request({ safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" }] }), /safetySettings/);
  rejects(request({ generationConfig: { topK: 5 } }), /topK/);
  rejects(request({ generationConfig: { responseModalities: ["IMAGE"] } }), /TEXT/);
  rejects(request({ generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } }), /Exact thinkingBudget/);
  rejects(request({ generationConfig: { responseMimeType: "text/x.enum" } }), /responseMimeType/);
  assert.doesNotThrow(() => geminiToChat(request({ safetySettings: [] }), options));
});

test("rejects malformed or contradictory request fields with 400 errors", () => {
  for (const value of [null, [], "text", {}]) rejects(value);
  for (const contents of [[], "text", [{ role: "assistant", parts: [{ text: "no" }] }], [{ parts: [] }], [{ parts: [{ text: "x", inlineData: {} }] }]]) rejects({ contents });
  for (const generationConfig of [
    { temperature: 3 }, { topP: -1 }, { maxOutputTokens: 0 }, { candidateCount: 9 }, { candidateCount: 1.5 },
    { stopSequences: ["1", "2", "3", "4", "5"] }, { responseSchema: { type: "OBJECT" } },
    { responseSchema: {}, responseJsonSchema: {}, responseMimeType: "application/json" },
    { thinkingConfig: { thinkingBudget: -1, thinkingLevel: "HIGH" } }, { thinkingConfig: { includeThoughts: "yes" } }
  ]) rejects(request({ generationConfig }));
  rejects(request({ tools: [{ functionDeclarations: [declaration(), declaration()] }] }), /Duplicate/);
  rejects(request({ tools: [{ functionDeclarations: [{ ...declaration(), parametersJsonSchema: {} }] }] }), /both/);
  rejects(request({ tools: [{ functionDeclarations: [{ name: "tool", parameters: null }] }] }), /object/);
  rejects(request({ contents: [{ role: "model", parts: [call("tool", null)] }] }), /object/);
  rejects(request({ contents: [{ role: null, parts: [{ text: "hello" }] }] }), /role/);
  rejects(request({ contents: [{ parts: [{ text: "secret", thought: true }] }] }), /model text/);
});
