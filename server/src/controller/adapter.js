// Controller Adapter: simulates the physical PLC / signal controller.
//
// The domain engine only EMITS "SEND_COMMAND" effects. This adapter receives them (after the DB commit)
// and answers asynchronously with ACK / NACK / OFFLINE, exactly like real hardware would. It has no access
// to engine internals: it only calls manager.submit(..., { type: 'ACK' }), i.e. the same path as
// POST /api/controller/ack.
//
// Behaviour per junction (in-memory, resets to AUTO_ACK on restart):
//   AUTO_ACK     answer ACK after latency_ms          (healthy PLC)
//   AUTO_NACK    answer NACK after latency_ms         (PLC rejects commands)
//   AUTO_OFFLINE answer OFFLINE after latency_ms      (PLC reports itself offline)
//   MANUAL       never answers by itself              (operator uses POST /api/controller/ack, or ack times out)

export const BEHAVIOR_MODES = ['AUTO_ACK', 'AUTO_NACK', 'AUTO_OFFLINE', 'MANUAL'];
const STATUS_FOR = { AUTO_ACK: 'ACK', AUTO_NACK: 'NACK', AUTO_OFFLINE: 'OFFLINE' };

export class ControllerAdapter {
  constructor({ manager, defaultLatencyMs = 300, logger = console }) {
    this.manager = manager;
    this.defaultLatencyMs = defaultLatencyMs;
    this.log = logger;
    this.behaviors = new Map();
    this.timers = new Set();
  }

  getBehavior(junctionId) {
    return this.behaviors.get(junctionId) ?? { mode: 'AUTO_ACK', latency_ms: this.defaultLatencyMs };
  }

  setBehavior(junctionId, { mode, latency_ms }) {
    const cur = this.getBehavior(junctionId);
    const next = { mode: mode ?? cur.mode, latency_ms: latency_ms ?? cur.latency_ms };
    this.behaviors.set(junctionId, next);
    return next;
  }

  /** Called by the runtime after a command was committed. Never blocks. */
  dispatch({ junctionId, command }) {
    const b = this.getBehavior(junctionId);
    const status = STATUS_FOR[b.mode];
    if (!status) return; // MANUAL: wait for an operator-simulated response
    this.respond(junctionId, { command_id: command.id, status, reason: 'SIM_PLC' }, b.latency_ms);
  }

  /** Deliver a controller response after delayMs (0 = immediately). Non-blocking (timer based). */
  respond(junctionId, ack, delayMs = 0) {
    const deliver = () =>
      this.manager.submit(junctionId, { type: 'ACK', ack }).catch((e) => this.log.error('[adapter ack]', e.message));
    if (!delayMs) return deliver();
    const t = setTimeout(() => {
      this.timers.delete(t);
      deliver();
    }, delayMs);
    t.unref?.();
    this.timers.add(t);
    return Promise.resolve({ scheduled: true, delay_ms: delayMs });
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
