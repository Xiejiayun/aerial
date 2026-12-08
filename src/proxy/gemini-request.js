function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function object(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`${path} must be an object`);
  return value;
}

function fields(value, allowed, path) {
  object(value, path);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${path}.${key} is not supported by the Copilot Gemini gateway`);
  }
}

function string(value, path, { empty = false } = {}) {
  if (typeof value !== "string" || (!empty && !value.length)) invalid(`${path} must be a ${empty ? "" : "nonempty "}string`);
  return value;
}

function number(value, path, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
    invalid(`${path} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}`);
  }
  return value;
}

function functionName(value, path) {
  string(value, path);
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(value)) invalid(`${path} must use a Chat-compatible function name (letters, digits, underscores or hyphens)`);
  return value;
}

// Recurse only into schema positions: properties called "type", enum values,
// defaults and examples are application data and must remain unchanged.
function schema(value, path) {
  if (typeof value === "boolean") return value;
  object(value, path);
  const result = { ...value };
  const normalizeType = (type) => {
    if (typeof type !== "string" || !["string", "number", "integer", "boolean", "array", "object", "null"].includes(type.toLowerCase())) {
      invalid(`${path}.type is not a supported JSON Schema type`);
    }
    return type.toLowerCase();
  };
  if (value.type !== undefined) result.type = Array.isArray(value.type) ? value.type.map(normalizeType) : normalizeType(value.type);
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    if (value[key] !== undefined) {
      object(value[key], `${path}.${key}`);
      result[key] = Object.fromEntries(Object.entries(value[key]).map(([name, child]) => [name, schema(child, `${path}.${key}.${name}`)]));
    }
  }
  for (const key of ["items", "additionalProperties", "not", "contains", "propertyNames", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties"]) {
    if (value[key] !== undefined) result[key] = schema(value[key], `${path}.${key}`);
  }
  for (const key of ["anyOf", "allOf", "oneOf", "prefixItems"]) {
    if (value[key] !== undefined) {
      if (!Array.isArray(value[key])) invalid(`${path}.${key} must be an array`);
      result[key] = value[key].map((child, index) => schema(child, `${path}.${key}[${index}]`));
    }
  }
  for (const key of ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"]) {
    if (value[key] !== undefined) {
      const count = typeof value[key] === "string" && /^\d+$/.test(value[key]) ? Number(value[key]) : value[key];
      result[key] = number(count, `${path}.${key}`, { min: 0, integer: true });
    }
  }
  // Gemini's property ordering annotation has no Chat API equivalent.
  delete result.propertyOrdering;
  if (value.nullable !== undefined) {
    if (typeof value.nullable !== "boolean") invalid(`${path}.nullable must be a boolean`);
    delete result.nullable;
    if (value.nullable) {
      // anyOf preserves constraints such as enum when adding nullability.
      return { anyOf: [result, { type: "null" }] };
    }
  }
  return result;
}

function toolsToChat(payload, result) {
  const declarations = [];
  const names = new Set();
  if (payload.tools !== undefined) {
    if (!Array.isArray(payload.tools)) invalid("tools must be an array");
    for (const [index, tool] of payload.tools.entries()) {
      const path = `tools[${index}]`;
      fields(tool, ["functionDeclarations"], path);
      if (!Array.isArray(tool.functionDeclarations)) invalid(`${path}.functionDeclarations must be an array`);
      for (const [declarationIndex, declaration] of tool.functionDeclarations.entries()) {
        const declarationPath = `${path}.functionDeclarations[${declarationIndex}]`;
        fields(declaration, ["name", "description", "parameters", "parametersJsonSchema"], declarationPath);
        const name = functionName(declaration.name, `${declarationPath}.name`);
        if (names.has(name)) invalid(`Duplicate function declaration: ${name}`);
        names.add(name);
        if (declaration.parameters !== undefined && declaration.parametersJsonSchema !== undefined) {
          invalid(`${declarationPath} cannot specify both parameters and parametersJsonSchema`);
        }
        const source = declaration.parameters !== undefined ? declaration.parameters
          : declaration.parametersJsonSchema !== undefined ? declaration.parametersJsonSchema : { type: "object", properties: {} };
        const parameters = schema(source, `${declarationPath}.parameters`);
        object(parameters, `${declarationPath}.parameters`);
        if (parameters.type !== undefined && parameters.type !== "object") invalid(`${declarationPath}.parameters must describe an object`);
        const fn = { name, parameters };
        if (declaration.description !== undefined) fn.description = string(declaration.description, `${declarationPath}.description`, { empty: true });
        declarations.push({ type: "function", function: fn });
      }
    }
  }
  if (declarations.length) result.tools = declarations;
  if (payload.toolConfig === undefined) return;
  fields(payload.toolConfig, ["functionCallingConfig"], "toolConfig");
  const config = payload.toolConfig.functionCallingConfig;
  if (config === undefined) return;
  fields(config, ["mode", "allowedFunctionNames"], "toolConfig.functionCallingConfig");
  const mode = config.mode === undefined ? "AUTO" : config.mode;
  if (!["AUTO", "NONE", "ANY", "MODE_UNSPECIFIED"].includes(mode)) invalid("toolConfig.functionCallingConfig.mode is not supported");
  if (config.allowedFunctionNames !== undefined) {
    if (!Array.isArray(config.allowedFunctionNames)) invalid("allowedFunctionNames must be an array");
    if (config.allowedFunctionNames.length) {
      if (mode !== "ANY") invalid("allowedFunctionNames requires function calling mode ANY");
      for (const name of config.allowedFunctionNames) {
        if (!names.has(name)) invalid("allowedFunctionNames must reference declared functions");
      }
      result.tools = declarations.filter((tool) => config.allowedFunctionNames.includes(tool.function.name));
    }
  }
  if (mode === "ANY" && !result.tools?.length) invalid("Function calling mode ANY requires declared functions");
  if (result.tools?.length) result.tool_choice = mode === "ANY" ? "required" : mode === "NONE" ? "none" : "auto";
}

function generationToChat(config, result) {
  if (config === undefined) return;
  fields(config, ["maxOutputTokens", "temperature", "topP", "candidateCount", "stopSequences", "seed", "presencePenalty", "frequencyPenalty", "responseMimeType", "responseSchema", "responseJsonSchema", "responseModalities", "thinkingConfig"], "generationConfig");
  const numeric = [
    ["maxOutputTokens", "max_completion_tokens", { min: 1, integer: true }],
    ["temperature", "temperature", { min: 0, max: 2 }],
    ["topP", "top_p", { min: 0, max: 1 }],
    ["candidateCount", "n", { min: 1, max: 8, integer: true }],
    ["seed", "seed", { min: -2147483648, max: 2147483647, integer: true }],
    ["presencePenalty", "presence_penalty", { min: -2, max: 2 }],
    ["frequencyPenalty", "frequency_penalty", { min: -2, max: 2 }]
  ];
  for (const [source, target, limits] of numeric) {
    if (config[source] !== undefined) result[target] = number(config[source], `generationConfig.${source}`, limits);
  }
  if (config.stopSequences !== undefined) {
    if (!Array.isArray(config.stopSequences) || config.stopSequences.length > 4) invalid("generationConfig.stopSequences supports at most four sequences through Chat");
    result.stop = config.stopSequences.map((value) => string(value, "generationConfig.stopSequences[]"));
  }
  if (config.responseModalities !== undefined && (!Array.isArray(config.responseModalities) || config.responseModalities.some((value) => value !== "TEXT"))) {
    invalid("Only TEXT responseModalities is supported");
  }
  if (config.responseSchema !== undefined && config.responseJsonSchema !== undefined) invalid("Only one response schema may be supplied");
  const responseSchema = config.responseSchema !== undefined ? config.responseSchema : config.responseJsonSchema;
  if (config.responseMimeType !== undefined && !["text/plain", "application/json"].includes(config.responseMimeType)) invalid("Only text/plain and application/json responseMimeType are supported");
  if (responseSchema !== undefined && config.responseMimeType !== "application/json") invalid("A response schema requires application/json responseMimeType");
  if (config.responseMimeType === "application/json") {
    result.response_format = responseSchema === undefined
      ? { type: "json_object" }
      : { type: "json_schema", json_schema: { name: "gemini_response", schema: schema(responseSchema, "generationConfig.responseSchema") } };
  }
  if (config.thinkingConfig !== undefined) {
    const thinking = config.thinkingConfig;
    fields(thinking, ["thinkingLevel", "thinkingBudget", "includeThoughts"], "generationConfig.thinkingConfig");
    if (thinking.includeThoughts !== undefined && typeof thinking.includeThoughts !== "boolean") invalid("thinkingConfig.includeThoughts must be a boolean");
    // includeThoughts controls the native response adapter, not upstream effort.
    if (thinking.thinkingLevel !== undefined && thinking.thinkingBudget !== undefined) invalid("Specify thinkingLevel or thinkingBudget, not both");
    if (thinking.thinkingLevel !== undefined) {
      const level = typeof thinking.thinkingLevel === "string" ? thinking.thinkingLevel.toLowerCase() : "";
      if (!["minimal", "low", "medium", "high", "xhigh"].includes(level)) invalid("thinkingConfig.thinkingLevel is not supported");
      result.reasoning_effort = level;
    }
    if (thinking.thinkingBudget !== undefined) {
      if (![-1, 0].includes(thinking.thinkingBudget)) invalid("Exact thinkingBudget limits are not supported; use thinkingLevel or -1 for the upstream default");
      if (thinking.thinkingBudget === 0) result.reasoning_effort = "none";
    }
  }
}

function imagePart(value, path) {
  fields(value, ["mimeType", "data"], path);
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(value.mimeType)) invalid(`${path}.mimeType must be a supported image format`);
  const data = string(value.data, `${path}.data`);
  // ProtoJSON bytes accept standard or URL-safe base64, with optional padding.
  // Validate before decoding: Buffer.from alone silently ignores malformed data.
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(data) || data.length % 4 === 1 || (data.includes("=") && data.length % 4 !== 0)) {
    invalid(`${path}.data must be valid base64`);
  }
  const normalized = Buffer.from(data, "base64").toString("base64");
  return { type: "image_url", image_url: { url: `data:${value.mimeType};base64,${normalized}` } };
}

function messageContent(parts) {
  return parts.every((part) => part.type === "text") ? parts.map((part) => part.text).join("") : parts;
}

function appendToolImages(images, responseParts, callId, path) {
  if (!Array.isArray(responseParts)) invalid(`${path} must be an array`);
  for (const [index, part] of responseParts.entries()) {
    const partPath = `${path}[${index}]`;
    fields(part, ["inlineData"], partPath);
    const { displayName, ...blob } = object(part.inlineData, `${partPath}.inlineData`);
    if (displayName !== undefined) string(displayName, `${partPath}.inlineData.displayName`, { empty: true });
    const image = imagePart(blob, `${partPath}.inlineData`);
    images.push({ type: "text", text: `Tool result image: ${JSON.stringify({ tool_call_id: callId, displayName })}` }, image);
  }
}

function contentsToChat(contents) {
  if (!Array.isArray(contents) || !contents.length) invalid("contents must be a nonempty array");
  const messages = [];
  const pending = [];
  const toolImages = [];
  const seenIds = new Set();
  const reservedIds = new Set(contents.flatMap((content) => Array.isArray(content?.parts) ? content.parts.map((part) => part?.functionCall?.id).filter(Boolean) : []));
  let sequence = 0;
  for (const [index, content] of contents.entries()) {
    const path = `contents[${index}]`;
    fields(content, ["role", "parts"], path);
    const role = content.role === undefined ? "user" : content.role;
    if (!["user", "model"].includes(role)) invalid(`${path}.role must be user or model`);
    if (!Array.isArray(content.parts) || !content.parts.length) invalid(`${path}.parts must be a nonempty array`);
    // agy sends tool results in response-only contents with role "model".
    // The part determines the tool role; it must not become an assistant turn.
    const responseOnly = content.parts.every((part) => part?.functionResponse !== undefined);
    if (role === "model" && content.parts.some((part) => part?.functionResponse !== undefined) && !responseOnly) {
      invalid("Model function responses cannot be mixed with other content parts");
    }
    if (role === "model" && !responseOnly && pending.length) invalid("Each function call must have a response before the next model turn");
    const parts = [];
    const calls = [];
    let reasoning = "";
    for (const [partIndex, part] of content.parts.entries()) {
      const partPath = `${path}.parts[${partIndex}]`;
      fields(part, ["text", "inlineData", "functionCall", "functionResponse", "thought", "thoughtSignature"], partPath);
      const kinds = ["text", "inlineData", "functionCall", "functionResponse"].filter((key) => part[key] !== undefined);
      if (kinds.length !== 1) invalid(`${partPath} must contain exactly one supported content field`);
      if (part.thought !== undefined && typeof part.thought !== "boolean") invalid(`${partPath}.thought must be a boolean`);
      if (part.thought && (role !== "model" || kinds[0] !== "text")) invalid("Only model text can be marked as a thought");
      if (part.thoughtSignature !== undefined && kinds[0] !== "functionCall") invalid("Thought signatures are supported only on function calls");
      if (part.text !== undefined) {
        const text = string(part.text, `${partPath}.text`, { empty: true });
        if (part.thought) reasoning += text;
        else parts.push({ type: "text", text });
      } else if (part.inlineData !== undefined) {
        if (role !== "user") invalid("Inline images are supported only in user content");
        parts.push(imagePart(part.inlineData, `${partPath}.inlineData`));
      } else if (part.functionCall !== undefined) {
        if (role !== "model") invalid("functionCall requires role model");
        const call = part.functionCall;
        fields(call, ["id", "name", "args"], `${partPath}.functionCall`);
        const name = functionName(call.name, `${partPath}.functionCall.name`);
        const args = call.args === undefined ? {} : object(call.args, `${partPath}.functionCall.args`);
        let id = call.id;
        if (id === undefined) {
          do { id = `call_gemini_${sequence++}`; } while (reservedIds.has(id) || seenIds.has(id));
        } else string(id, `${partPath}.functionCall.id`);
        if (seenIds.has(id)) invalid("Function call IDs must be unique within the conversation");
        seenIds.add(id);
        const converted = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
        if (part.thoughtSignature !== undefined) {
          converted.extra_content = { google: { thought_signature: string(part.thoughtSignature, `${partPath}.thoughtSignature`) } };
        }
        calls.push(converted);
        pending.push({ id, name });
      } else {
        const response = part.functionResponse;
        fields(response, ["id", "name", "response", "parts"], `${partPath}.functionResponse`);
        const name = functionName(response.name, `${partPath}.functionResponse.name`);
        object(response.response, `${partPath}.functionResponse.response`);
        if (response.id !== undefined) string(response.id, `${partPath}.functionResponse.id`);
        const match = pending.findIndex((call) => response.id !== undefined ? call.id === response.id && call.name === name : call.name === name);
        if (match < 0) invalid("functionResponse must match an unanswered functionCall by ID and name, or by name in call order");
        const [call] = pending.splice(match, 1);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(response.response) });
        if (response.parts !== undefined) appendToolImages(toolImages, response.parts, call.id, `${partPath}.functionResponse.parts`);
      }
    }
    if (role === "model" && !responseOnly) {
      const message = { role: "assistant", content: parts.length ? messageContent(parts) : null };
      if (reasoning) message.reasoning_content = reasoning;
      if (calls.length) message.tool_calls = calls;
      messages.push(message);
    } else if (parts.length || (toolImages.length && !pending.length)) {
      if (pending.length) invalid("All pending function calls must be answered before user text or images");
      messages.push({ role: "user", content: messageContent(toolImages.concat(parts)) });
      toolImages.length = 0;
    }
  }
  if (pending.length) invalid("Each function call must have a response before generating the next turn");
  return messages;
}

export function geminiToChat(payload, { model, stream = false } = {}) {
  fields(payload, ["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "safetySettings"], "request");
  string(model, "model");
  if (payload.safetySettings !== undefined && (!Array.isArray(payload.safetySettings) || payload.safetySettings.length)) {
    invalid("Custom safetySettings are not supported by Copilot");
  }
  const messages = [];
  if (payload.systemInstruction !== undefined) {
    fields(payload.systemInstruction, ["role", "parts"], "systemInstruction");
    const parts = payload.systemInstruction.parts;
    if (!Array.isArray(parts) || !parts.length) invalid("systemInstruction.parts must be a nonempty array");
    messages.push({ role: "system", content: parts.map((part, index) => {
      fields(part, ["text"], `systemInstruction.parts[${index}]`);
      return string(part.text, `systemInstruction.parts[${index}].text`, { empty: true });
    }).join("\n") });
  }
  messages.push(...contentsToChat(payload.contents));
  const result = { model, messages, stream: Boolean(stream) };
  if (stream) result.stream_options = { include_usage: true };
  toolsToChat(payload, result);
  generationToChat(payload.generationConfig, result);
  return result;
}
