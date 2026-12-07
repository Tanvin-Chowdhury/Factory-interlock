// Thin API client. Throws { status, code, message, details } so the UI can show precise errors.
async function call(method, url, body) {
  let res;
  try {
    res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw { status: 0, code: 'OFFLINE', message: 'Cannot reach the backend. Check that the server is running.' };
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const e = data?.error ?? data ?? {};
    throw { status: res.status, code: e.code ?? 'ERROR', message: e.message ?? `Request failed (${res.status})`, details: e.details, body: data };
  }
  return data;
}

export const api = {
  junctions: () => call('GET', '/api/junctions'),
  junction: (id) => call('GET', `/api/junctions/${id}`),
  createJunction: (name) => call('POST', '/api/junctions', { name }),
  history: (id, f) => {
    const q = new URLSearchParams();
    Object.entries(f).forEach(([k, v]) => v && q.set(k, v));
    q.set('limit', '80');
    return call('GET', `/api/junctions/${id}/history?${q}`);
  },
  telemetry: (e) => call('POST', '/api/telemetry/events', e),
  command: (id, c) => call('POST', `/api/junctions/${id}/commands`, c),
  ack: (b) => call('POST', '/api/controller/ack', b),
  behavior: (id, b) => call('PUT', `/api/junctions/${id}/controller`, b),
};

let seq = Date.now(); // monotonic; a vehicle's CLEARED always gets a higher number than its ARRIVED
export const nextSeq = () => ++seq;
export const uid = () => `ui-${crypto.randomUUID()}`;
