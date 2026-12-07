// Request validation (transport layer only). Returns { ok, errors, value }. No framework imports.
import { DIRECTIONS } from '../domain/invariants.js';
import { VEHICLE_TYPES } from '../domain/config.js';
import { BEHAVIOR_MODES } from '../controller/adapter.js';

export const EVENT_TYPES = ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isObj = (b) => b && typeof b === 'object' && !Array.isArray(b);

function parseTimestamp(t) {
  if (typeof t === 'number' && Number.isFinite(t) && t > 0) return t;
  if (typeof t === 'string' && t.length <= 64) {
    const ms = Date.parse(t);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function validateTelemetry(body) {
  const errors = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  const need = (cond, msg) => { if (!cond) errors.push(msg); };

  need(typeof body.junction_id === 'string' && ID_RE.test(body.junction_id), 'junction_id is required (string id)');
  need(typeof body.event_id === 'string' && ID_RE.test(body.event_id), 'event_id is required (1-128 chars: letters, digits, . _ : -)');
  need(EVENT_TYPES.includes(body.event_type), `event_type must be one of ${EVENT_TYPES.join(', ')}`);
  need(typeof body.vehicle_id === 'string' && ID_RE.test(body.vehicle_id), 'vehicle_id is required (1-128 chars: letters, digits, . _ : -)');
  need(VEHICLE_TYPES.includes(body.vehicle_type), `vehicle_type must be one of ${VEHICLE_TYPES.join(', ')}`);
  need(DIRECTIONS.includes(body.direction), `direction must be one of ${DIRECTIONS.join(', ')}`);
  need(Number.isSafeInteger(body.sequence_no) && body.sequence_no >= 0, 'sequence_no must be a non-negative integer');
  const ts = parseTimestamp(body.timestamp);
  need(ts !== null, 'timestamp must be an ISO-8601 string or epoch milliseconds');
  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    errors,
    value: {
      junction_id: body.junction_id,
      event: {
        event_id: body.event_id,
        event_type: body.event_type,
        vehicle_id: body.vehicle_id,
        vehicle_type: body.vehicle_type,
        direction: body.direction,
        sequence_no: body.sequence_no,
        timestamp: new Date(ts).toISOString(),
      },
    },
  };
}

export function validateCommand(body) {
  const errors = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  const types = ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC'];
  if (!types.includes(body.type)) errors.push(`type must be one of ${types.join(', ')}`);
  if (body.operator_id !== undefined && !(typeof body.operator_id === 'string' && body.operator_id.length >= 1 && body.operator_id.length <= 64)) errors.push('operator_id must be a string (1-64 chars)');
  if (body.request_id !== undefined && !(typeof body.request_id === 'string' && ID_RE.test(body.request_id))) errors.push('request_id must be a string id');
  const value = { type: body.type, operator_id: body.operator_id ?? 'operator' };

  if (body.type === 'MANUAL_GREEN_REQUEST') {
    if (!DIRECTIONS.includes(body.direction)) errors.push(`direction must be one of ${DIRECTIONS.join(', ')}`);
    value.direction = body.direction;
    if (body.ttl_seconds !== undefined) {
      if (!(typeof body.ttl_seconds === 'number' && body.ttl_seconds >= 1 && body.ttl_seconds <= 300)) errors.push('ttl_seconds must be a number between 1 and 300');
      else value.ttl_ms = Math.round(body.ttl_seconds * 1000);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors, value, request_id: body.request_id };
}

export function validateAck(body) {
  const errors = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  if (!(typeof body.junction_id === 'string' && ID_RE.test(body.junction_id))) errors.push('junction_id is required');
  if (!['ACK', 'NACK', 'OFFLINE'].includes(body.status)) errors.push('status must be one of ACK, NACK, OFFLINE');
  if (body.command_id !== undefined && !(typeof body.command_id === 'string' && body.command_id.length <= 128)) errors.push('command_id must be a string');
  if (body.delay_ms !== undefined && !(Number.isFinite(body.delay_ms) && body.delay_ms >= 0 && body.delay_ms <= 60000)) errors.push('delay_ms must be between 0 and 60000');
  if (body.reason !== undefined && typeof body.reason !== 'string') errors.push('reason must be a string');
  return errors.length ? { ok: false, errors } : { ok: true, errors, value: body };
}

export function validateBehavior(body) {
  const errors = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  if (body.mode !== undefined && !BEHAVIOR_MODES.includes(body.mode)) errors.push(`mode must be one of ${BEHAVIOR_MODES.join(', ')}`);
  if (body.latency_ms !== undefined && !(Number.isFinite(body.latency_ms) && body.latency_ms >= 0 && body.latency_ms <= 10000)) errors.push('latency_ms must be between 0 and 10000');
  if (body.mode === undefined && body.latency_ms === undefined) errors.push('provide mode and/or latency_ms');
  return errors.length ? { ok: false, errors } : { ok: true, errors, value: body };
}

export function validateJunction(body) {
  const errors = [];
  if (!isObj(body)) return { ok: false, errors: ['body must be a JSON object'] };
  if (!(typeof body.name === 'string' && body.name.trim().length >= 1 && body.name.trim().length <= 60)) errors.push('name is required (1-60 chars)');
  let id = body.id;
  if (id === undefined && typeof body.name === 'string') {
    id = body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  }
  if (!(typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(id))) errors.push('id must match [a-z0-9][a-z0-9_-]{0,39} (or omit it to derive it from the name)');
  if (body.config !== undefined && !isObj(body.config)) errors.push('config must be an object');
  return errors.length ? { ok: false, errors } : { ok: true, errors, value: { id, name: body.name.trim(), config: body.config ?? {} } };
}

export function parseHistoryQuery(q) {
  const list = (v) => (v ? String(v).split(',').map((x) => x.trim()).filter(Boolean) : undefined);
  const time = (v) => {
    if (v === undefined || v === '') return undefined;
    const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const errors = [];
  const from = time(q.from);
  const to = time(q.to);
  if (Number.isNaN(from)) errors.push('from must be ISO-8601 or epoch ms');
  if (Number.isNaN(to)) errors.push('to must be ISO-8601 or epoch ms');
  const directions = list(q.direction);
  if (directions?.some((d) => !DIRECTIONS.includes(d))) errors.push('direction must be N, S, E and/or W');
  return {
    ok: errors.length === 0,
    errors,
    value: {
      types: list(q.event_type ?? q.type),
      directions,
      modes: list(q.mode),
      vehicle_id: q.vehicle_id || undefined,
      from,
      to,
      before_id: q.before_id ? Number(q.before_id) : undefined,
      limit: q.limit ? Number(q.limit) : 100,
    },
  };
}
