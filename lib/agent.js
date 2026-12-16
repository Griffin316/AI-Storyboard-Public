/* Tool-calling loop for the assistant. Provider-neutral transcript:
 *   { role: "user", text, images? }                          images: [{ file, mime, data (base64) }]
 *   a tool result may carry pictures for the model to look at: result._images = [{ file, mime, data }]
 *   { role: "assistant", text, calls: [{ id, name, args }], raw }   raw = provider-native turn, echoed back verbatim
 *   { role: "tool", results: [{ id, name, result }] }
 * Gemini 3 requires its thought signatures to be returned with function calls; echoing `raw`
 * (the model's own content object) preserves them. */

const { geminiGenerate, anthropicMessages, ollamaChat, postJson } = require("./providers.js");

const MAX_RESULT_CHARS = 12000;

/** The pictures a user message or a tool result carries (only those whose data is still there). */
const picsOf = (list) => (Array.isArray(list) ? list.filter((p) => p && p.data) : []);
const resultPics = (results) => (results || []).flatMap((r) => picsOf(r.result && r.result._images));
/** A tool result without its pictures (they go to the model as pictures, not as text). */
const bare = (result) => (result && typeof result === "object" && result._images ? (({ _images, ...rest }) => ({ ...rest, pictures: (_images || []).map((p) => p.file || "picture") }))(result) : result);

function resultText(result) {
  result = bare(result);
  const s = typeof result === "string" ? result : JSON.stringify(result);
  return s.length > MAX_RESULT_CHARS ? s.slice(0, MAX_RESULT_CHARS) + "…(truncated; ask for a narrower range)" : s;
}

/* ---------------- Gemini ---------------- */

// Gemini rejects OBJECT schemas with no properties, so parameterless tools omit `parameters`.
const hasParams = (t) => t.parameters && Object.keys(t.parameters.properties || {}).length > 0;

function toGemini(history) {
  return history.map((m) => {
    if (m.role === "user") return { role: "user", parts: [...picsOf(m.images).map((p) => ({ inline_data: { mime_type: p.mime, data: p.data } })), { text: m.text }] };
    if (m.role === "assistant") {
      if (m.raw && (m.rawProvider || "gemini") === "gemini") return m.raw;
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.calls || []) parts.push({ functionCall: { name: c.name, args: c.args || {}, ...(c.id ? { id: c.id } : {}) } });
      return { role: "model", parts };
    }
    return {
      role: "user",
      parts: [
        ...m.results.map((r) => ({
          functionResponse: { name: r.name, ...(r.id ? { id: r.id } : {}), response: { result: resultText(r.result) } },
        })),
        // Pictures a tool returned, right after its answer.
        ...resultPics(m.results).map((p) => ({ inline_data: { mime_type: p.mime, data: p.data } })),
      ],
    };
  });
}

async function geminiTurn(cfg, ctx, { system, history, tools }) {
  const cand = await geminiGenerate(ctx, cfg, {
    systemInstruction: { parts: [{ text: system }] },
    contents: toGemini(history),
    tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, ...(hasParams(t) ? { parameters: t.parameters } : {}) })) }],
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
  });
  const parts = cand.content?.parts || [];
  if (!parts.length) throw new Error(`The model returned nothing (finish: ${cand.finishReason || "?"})`);
  const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
  const calls = parts.filter((p) => p.functionCall).map((p) => ({ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args || {} }));
  return { text, calls, raw: { role: "model", parts } };
}

/* ---------------- OpenAI-compatible ---------------- */

function toOpenAI(history, system) {
  const out = [{ role: "system", content: system }];
  for (const m of history) {
    if (m.role === "user") {
      const pics = picsOf(m.images);
      out.push({ role: "user", content: pics.length ? [...pics.map((p) => ({ type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } })), { type: "text", text: m.text }] : m.text });
    } else if (m.role === "assistant") {
      const msg = { role: "assistant", content: m.text || null };
      if (m.calls?.length) msg.tool_calls = m.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
      out.push(msg);
    } else {
      for (const r of m.results) out.push({ role: "tool", tool_call_id: r.id, content: resultText(r.result) });
      // A tool message carries text only: the pictures it returned follow as the user's.
      const pics = resultPics(m.results);
      if (pics.length) out.push({ role: "user", content: [{ type: "text", text: "The pictures the tools returned:" }, ...pics.map((p) => ({ type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } }))] });
    }
  }
  return out;
}

async function openaiTurn(cfg, ctx, { system, history, tools }) {
  const key = await ctx.secret(cfg.apiKeySecret);
  const res = await postJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, key ? { Authorization: `Bearer ${key}` } : {}, {
    model: cfg.model,
    messages: toOpenAI(history, system),
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
    tool_choice: "auto",
  });
  const msg = (await res.json()).choices?.[0]?.message || {};
  const calls = (msg.tool_calls || []).map((c) => {
    let args = {};
    try { args = JSON.parse(c.function?.arguments || "{}"); } catch { args = { _unparsed: c.function?.arguments }; }
    return { id: c.id, name: c.function?.name, args };
  });
  return { text: String(msg.content || "").trim(), calls };
}

/* ---------------- Anthropic (Claude) ---------------- */

/**
 * History → Messages API. Claude's own turns are sent back exactly as received (`raw`), which keeps
 * their thinking blocks valid. Turns made by another provider are rebuilt from text and tool calls,
 * with ids invented where that provider gave none. All results of one turn go in a single user message.
 */
function toAnthropic(history) {
  const out = [];
  let ids = [];
  history.forEach((m, mi) => {
    if (m.role === "user") {
      const pics = picsOf(m.images);
      out.push({ role: "user", content: pics.length ? [...pics.map((p) => ({ type: "image", source: { type: "base64", media_type: p.mime, data: p.data } })), { type: "text", text: m.text }] : m.text });
    } else if (m.role === "assistant") {
      const own = m.raw && m.rawProvider === "anthropic";
      ids = (m.calls || []).map((c, ci) => c.id || `toolu_local_${mi}_${ci}`);
      if (own) return void out.push(m.raw);
      const content = [];
      if (m.text) content.push({ type: "text", text: m.text });
      (m.calls || []).forEach((c, ci) => content.push({ type: "tool_use", id: ids[ci], name: c.name, input: c.args || {} }));
      if (content.length) out.push({ role: "assistant", content });
    } else {
      out.push({
        role: "user",
        content: m.results.map((r, ri) => {
          const pics = picsOf(r.result && r.result._images);
          return {
            type: "tool_result",
            tool_use_id: r.id || ids[ri],
            // A result with pictures: its text, then the pictures, in the result itself.
            content: pics.length ? [{ type: "text", text: resultText(r.result) }, ...pics.map((p) => ({ type: "image", source: { type: "base64", media_type: p.mime, data: p.data } }))] : resultText(r.result),
            ...(r.result && r.result.error ? { is_error: true } : {}),
          };
        }),
      });
    }
  });
  return out;
}

const PROJECT_MARKER = "\n\nCurrent project:";

async function anthropicTurn(cfg, ctx, { system, history, tools }) {
  // The instructions (and the tool list before them) are the same on every step and can be cached;
  // the project snapshot at the end changes after each edit, so it goes after the cache breakpoint.
  const cut = system.lastIndexOf(PROJECT_MARKER);
  const systemBlocks = cut > 0
    ? [{ type: "text", text: system.slice(0, cut), cache_control: { type: "ephemeral" } }, { type: "text", text: system.slice(cut).trim() }]
    : [{ type: "text", text: system }];
  const message = await anthropicMessages(ctx, cfg, {
    system: systemBlocks,
    messages: toAnthropic(history),
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters || { type: "object", properties: {} } })),
  });
  const content = message.content || [];
  const text = content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  const calls = content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input || {} }));
  return { text, calls, raw: { role: "assistant", content } };
}

/* ---------------- Ollama (local models) ---------------- */

/** History → Ollama /api/chat messages. Tool results are one "tool" message each, named by tool. */
function toOllama(history, system) {
  const out = [{ role: "system", content: system }];
  for (const m of history) {
    if (m.role === "user") {
      const pics = picsOf(m.images);
      out.push({ role: "user", content: m.text, ...(pics.length ? { images: pics.map((p) => p.data) } : {}) });
    } else if (m.role === "assistant") {
      if (m.raw && m.rawProvider === "ollama") { out.push(m.raw); continue; }
      const msg = { role: "assistant", content: m.text || "" };
      if (m.calls && m.calls.length) msg.tool_calls = m.calls.map((c, i) => ({ type: "function", function: { index: i, name: c.name, arguments: c.args || {} } }));
      out.push(msg);
    } else {
      for (const r of m.results) out.push({ role: "tool", tool_name: r.name, content: resultText(r.result) });
      const pics = resultPics(m.results);
      if (pics.length) out.push({ role: "user", content: "The pictures the tools returned:", images: pics.map((p) => p.data) });
    }
  }
  return out;
}

async function ollamaTurn(cfg, ctx, { system, history, tools }) {
  const json = await ollamaChat(ctx, cfg, {
    messages: toOllama(history, system),
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters || { type: "object", properties: {} } } })),
  });
  const message = json.message || {};
  const calls = (message.tool_calls || []).map((c) => {
    let args = (c.function && c.function.arguments) || {};
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { _unparsed: args }; } }
    return { name: c.function && c.function.name, args };
  });
  return { text: String(message.content || "").trim(), calls, raw: message };
}

const ADAPTERS = { anthropic: anthropicTurn, gemini: geminiTurn, ollama: ollamaTurn, openai: openaiTurn };

/**
 * Run one user command to completion.
 * onEvent({type:"text"|"tool"|"stopped", ...}); shouldStop() is checked between steps.
 */
async function runAgent({ providerName, cfg, ctx, tools, history, userText, userImages = [], system, maxSteps = 15, onEvent = () => {}, shouldStop = () => false }) {
  const turn = ADAPTERS[providerName];
  if (!turn) throw new Error(`The assistant supports LLM providers: ${Object.keys(ADAPTERS).join(", ")} (current: ${providerName})`);
  // What earlier requests read with tools is not sent again in full: it fills a local model's context.
  compactHistory(history);
  history.push({ role: "user", text: userText, ...(picsOf(userImages).length ? { images: picsOf(userImages) } : {}) });
  for (let step = 0; step < maxSteps; step++) {
    if (shouldStop()) { onEvent({ type: "stopped" }); return ""; }
    const t = await turn(cfg, ctx, { system: typeof system === "function" ? system() : system, history, tools });
    history.push({ role: "assistant", text: t.text, calls: t.calls, raw: t.raw, rawProvider: providerName });
    if (t.text) onEvent({ type: "text", text: t.text });
    if (!t.calls.length) return t.text;
    const results = [];
    for (const call of t.calls) {
      const tool = tools.find((x) => x.name === call.name);
      let result;
      if (!tool) result = { error: `Unknown tool ${call.name}` };
      else {
        try { result = await tool.run(call.args || {}); } catch (e) { result = { error: e.message || String(e) }; }
      }
      onEvent({ type: "tool", name: call.name, args: call.args, result });
      results.push({ id: call.id, name: call.name, result });
      if (shouldStop()) break;
    }
    // Every call must get a response, even if we stopped mid-way.
    for (const call of t.calls.slice(results.length)) results.push({ id: call.id, name: call.name, result: { error: "Stopped by the user" } });
    history.push({ role: "tool", results });
  }
  onEvent({ type: "stopped", reason: `step limit (${maxSteps})` });
  return "";
}

/** Drop the oldest whole commands so the transcript stays under `maxMessages` and about `maxChars` characters. */
function trimHistory(history, maxMessages = 60, maxChars = 120000) {
  const size = () => history.reduce((n, m) => n + JSON.stringify({ ...m, raw: undefined, images: undefined, results: m.results && m.results.map((r) => ({ ...r, result: bare(r.result) })) }).length, 0);
  while (history.length > maxMessages || (history.length > 1 && size() > maxChars)) {
    const next = history.findIndex((m, i) => i > 0 && m.role === "user");
    if (next < 0) break;
    history.splice(0, next);
  }
  return history;
}

/**
 * The results of tools that earlier requests called are replaced by a line saying what they were: the
 * assistant can call a tool again when it needs it now, and a long list of 48 shots is not carried
 * through every later request. Results of the last `keep` requests stay whole.
 */
function compactHistory(history, { keep = 1, maxChars = 600 } = {}) {
  const starts = history.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0);
  const until = starts.length > keep ? starts[starts.length - keep] : 0;
  // Pictures of earlier requests are not sent again (they are large): their files are named in the text instead.
  for (const m of history) {
    if (m.role === "user" && Array.isArray(m.images) && m.images.some((p) => p.data)) {
      m.text = `${m.text}\n[pictures sent with this earlier message: ${m.images.map((p) => p.file || "picture").join(", ")}]`;
      m.images = m.images.map(({ data, ...rest }) => rest);
    }
    if (m.role === "tool" && Array.isArray(m.results)) for (const r of m.results) if (r.result && r.result._images) r.result = bare(r.result);
  }
  for (let i = 0; i < until; i++) {
    const m = history[i];
    if (m.role !== "tool" || !Array.isArray(m.results)) continue;
    for (const r of m.results) {
      const text = JSON.stringify(r.result);
      if (text && text.length > maxChars && !(r.result && r.result.omitted)) r.result = { omitted: `${r.name} result of an earlier request (${Math.round(text.length / 1024)} KB): call ${r.name} again if it is needed now` };
    }
  }
  return history;
}

module.exports = { runAgent, trimHistory, compactHistory, toGemini, toOpenAI, toAnthropic, toOllama, ADAPTERS };
