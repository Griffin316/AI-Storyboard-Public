/* Test helpers: a scripted fetch mock and an in-memory project folder. */
function response(body, { status = 200, headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  headers = { ...headers, get: (k) => lower[String(k).toLowerCase()] ?? null };
  const bytes = typeof body === "string" ? new TextEncoder().encode(body)
    : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => new TextDecoder().decode(bytes),
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? url.includes(match) : match.test(url)) return handler(url, init, calls);
    }
    throw new Error(`Unmocked fetch: ${url}`);
  };
  fn.calls = calls;
  return fn;
}

function memoryIO() {
  const files = new Map();
  return {
    files,
    rootPath: "/tmp/story",
    abs: (rel) => `/tmp/story/${rel}`,
    async writeBytes(rel, u8) {
      if (files.has(rel)) throw new Error(`test io: refusing to overwrite ${rel}`);
      files.set(rel, u8);
    },
    async exists(rel) { return files.has(rel); },
    async readBytes(rel) {
      if (!files.has(rel)) throw new Error(`missing ${rel}`);
      return files.get(rel);
    },
  };
}

module.exports = { response, mockFetch, memoryIO };
