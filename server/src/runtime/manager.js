// Runtime: wires the pure engine to persistence and the controller adapter.
//
// CONCURRENCY STRATEGY
//   1. Per-junction serial queue (actor/mailbox): every input (telemetry, command, ACK, tick, boot) for a
//      junction is a job in a promise chain, executed strictly one at a time. Events that arrive
//      milliseconds apart are therefore linearised; the engine never sees two inputs at once.
//      Different junctions run independently.
//   2. Optimistic locking in the DB (junction_state.version) as a second safeguard: if another process/writer
//      changed the row, commit() throws VersionConflict, we reload and recompute (max 3 attempts).
//   3. Idempotency key + state + audit are committed in ONE transaction.
//   4. Controller effects are executed only AFTER a successful commit (never announce what was not persisted).
//   5. No blocking sleep anywhere: phase timing is a deadline stored in state, advanced by a 250 ms tick that
//      is itself just another queued input.

import { createInitialState, step } from '../domain/engine.js';
import { SafetyViolation } from '../domain/invariants.js';
import { normalizeConfig } from '../domain/config.js';
import { toView } from '../domain/view.js';
import { VersionConflict } from '../persistence/db.js';

export class NotFoundError extends Error {
  constructor(id) {
    super(`Junction "${id}" not found`);
    this.name = 'NotFoundError';
    this.code = 'JUNCTION_NOT_FOUND';
  }
}
export class ConflictError extends Error {
  constructor(message, code = 'CONFLICT') {
    super(message);
    this.name = 'ConflictError';
    this.code = code;
  }
}

export class JunctionManager {
  constructor({ db, clock = () => Date.now(), tickMs = 250, logger = console }) {
    this.db = db;
    this.clock = clock;
    this.tickMs = tickMs;
    this.log = logger;
    this.adapter = null;
    this.cache = new Map(); // id -> { id, name, config, state, version }
    this.chains = new Map(); // id -> Promise tail of the serial queue
    this.tickQueued = new Set();
    this.createdThisRun = new Set(); // created by this process: nothing to recover from
    this.timer = null;
  }

  setAdapter(adapter) {
    this.adapter = adapter;
  }

  /* ---------------- lifecycle ---------------- */

  /** Load junctions and run crash recovery (BOOT) for each, then start the tick loop. */
  async start() {
    for (const rec of this.db.listJunctions()) {
      if (!this.cache.has(rec.id)) this.cache.set(rec.id, rec);
    }
    // Crash recovery: every junction loaded from disk is re-driven to a confirmed ALL_RED.
    for (const id of [...this.cache.keys()]) {
      if (this.createdThisRun.has(id)) continue;
      await this.submit(id, { type: 'BOOT' });
    }
    this.timer = setInterval(() => this.tickAll(), this.tickMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tickAll() {
    for (const id of this.cache.keys()) {
      if (this.tickQueued.has(id)) continue; // never pile up ticks behind a slow queue
      this.tickQueued.add(id);
      this.submit(id, { type: 'TICK' })
        .catch((e) => this.log.error(`[tick ${id}]`, e.message))
        .finally(() => this.tickQueued.delete(id));
    }
  }

  /* ---------------- serial queue ---------------- */

  _enqueue(id, job) {
    const tail = this.chains.get(id) ?? Promise.resolve();
    const run = tail.then(job, job);
    this.chains.set(id, run.catch(() => {}));
    return run;
  }

  _record(id) {
    let rec = this.cache.get(id);
    if (!rec) {
      rec = this.db.loadJunction(id);
      if (!rec) throw new NotFoundError(id);
      this.cache.set(id, rec);
    }
    return rec;
  }

  /* ---------------- queries ---------------- */

  has(id) {
    return this.cache.has(id) || !!this.db.loadJunction(id);
  }

  view(id) {
    const rec = this._record(id);
    return toView(rec.state, rec.config, this.clock());
  }

  listViews() {
    return [...this.cache.values()].map((rec) => ({ id: rec.id, name: rec.name, ...toView(rec.state, rec.config, this.clock()) }));
  }

  describe(id) {
    const rec = this._record(id);
    return { id: rec.id, name: rec.name, config: rec.config, version: rec.version, createdAt: rec.createdAt };
  }

  /* ---------------- commands ---------------- */

  async createJunction({ id, name, config = {} }) {
    if (this.cache.has(id) || this.db.loadJunction(id)) throw new ConflictError(`Junction "${id}" already exists`, 'JUNCTION_EXISTS');
    const cfg = normalizeConfig(config); // throws INVALID_CONFIG
    const now = this.clock();
    const state = createInitialState(id, now);
    const audit = [{ ts: now, junction_id: id, type: 'JUNCTION_CREATED', mode: state.mode, data: { name, config: cfg } }];
    this.db.createJunction({ id, name, config: cfg }, state, audit, now);
    const rec = { id, name, config: cfg, state, version: 1, createdAt: now };
    this.cache.set(id, rec);
    this.createdThisRun.add(id);
    return this.view(id);
  }

  /**
   * Submit one input to the junction's serial queue.
   * opts.dedupeKey -> idempotency: the same key is applied at most once, ever (persisted).
   */
  submit(id, input, opts = {}) {
    return this._enqueue(id, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const rec = this._record(id);
        const now = this.clock();

        if (opts.dedupeKey && this.db.isProcessed(opts.dedupeKey)) {
          this.db.appendAudit([
            { ts: now, junction_id: id, type: input.type === 'TELEMETRY' ? 'TELEMETRY_DUPLICATE' : 'REQUEST_DUPLICATE', mode: rec.state.mode, direction: input.event?.direction ?? null, vehicle_id: input.event?.vehicle_id ?? null, data: { key: opts.dedupeKey } },
          ]);
          return { duplicate: true, result: { outcome: 'DUPLICATE' }, view: this.view(id) };
        }

        let out;
        try {
          out = step(rec.state, input, rec.config, now);
        } catch (e) {
          if (!(e instanceof SafetyViolation)) throw e;
          // The engine refused to produce an unsafe state. Nothing was committed. Drive the junction to fail-safe.
          this.log.error(`[safety] ${id}: ${e.message}`);
          out = step(rec.state, { type: 'FAULT', reason: 'SAFETY_VIOLATION', details: { message: e.message, input_type: input.type } }, rec.config, now);
          out.result = { outcome: 'FAULT', message: e.message };
        }

        // Idle ticks (nothing logged, nothing to send) are not persisted: avoids 4 writes/second/junction.
        const idle = input.type === 'TICK' && out.audit.length === 0 && out.effects.length === 0;
        let version = rec.version;
        if (!idle) {
          try {
            version = this.db.commit(id, out.state, rec.version, out.audit, opts.dedupeKey ?? null, input.type.toLowerCase(), now);
          } catch (e) {
            if (e instanceof VersionConflict) {
              this.cache.delete(id); // someone else wrote: reload and recompute
              continue;
            }
            if (opts.dedupeKey && /UNIQUE|PRIMARY KEY|constraint/i.test(String(e.message))) {
              this.cache.delete(id);
              continue; // lost a race on the idempotency key: next attempt reports DUPLICATE
            }
            throw e;
          }
        }
        this.cache.set(id, { ...rec, state: out.state, version });

        for (const eff of out.effects) {
          try {
            this.adapter?.dispatch(eff);
          } catch (e) {
            this.log.error('[adapter]', e.message);
          }
        }
        return { duplicate: false, result: out.result, view: this.view(id) };
      }
      throw new ConflictError(`Could not commit input for ${id} after retries`, 'COMMIT_CONFLICT');
    });
  }

  /** The id of the command currently awaiting a controller answer (used when an ACK omits command_id). */
  pendingCommandId(id) {
    return this._record(id).state.pending?.id ?? null;
  }
}
