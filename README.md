# Factory Floor Traffic & Bay Interlock System

Event-driven backend + operator console for a manufacturing plant junction (forklifts, AGVs, trucks, emergency vehicles).
Backend: Node.js 22, Express, SQLite (`node:sqlite`, no native build). Frontend: React + Vite. Tests: `node:test` (32 tests).

## Run it

```bash
# 1. backend (needs Node >= 22.5)
cd server && npm install
npm test            # 32 tests: domain engine + HTTP/SQLite integration
npm start           # http://localhost:4000  (creates data/interlock.db, seeds "Junction A" on an empty DB)

# 2. frontend, either:
cd client && npm install && npm run build   # then open http://localhost:4000 (backend serves client/dist)
# or for development:
cd client && npm run dev                    # http://localhost:5173 (proxies /api to :4000)
```
Env vars: `PORT` (4000), `DB_PATH`, `TICK_MS` (250), `PLC_LATENCY_MS` (300), `SEED_JUNCTION=false`.
API examples: `api.http` (VS Code REST Client / JetBrains HTTP client).

## API

| Method & path | Purpose |
|---|---|
| `POST /api/telemetry/events` | Idempotent VEHICLE_ARRIVED / VEHICLE_CLEARED ingestion |
| `POST /api/junctions/:id/commands` | `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC` (intents only) |
| `POST /api/controller/ack` | Simulate controller `ACK` / `NACK` / `OFFLINE`, optional `delay_ms` |
| `PUT  /api/junctions/:id/controller` | Choose simulated PLC behaviour (auto-ACK, auto-NACK, auto-offline, silent) |
| `GET  /api/junctions/:id/history` | Immutable audit log; filters `event_type`, `direction`, `mode`, `vehicle_id`, `from`, `to`, `limit`, `before_id` |
| `POST /api/junctions`, `GET /api/junctions[/:id]` | Create / list / read junctions |

Status codes: `400` validation (with a `details` list), `404` unknown junction, `409` rejected command (domain code in `code`), `200` otherwise (duplicates return `200` with `duplicate: true`), `202` for a delayed ACK.
There is **no endpoint that writes signal states**; clients can only submit intents.

---

## 1. Architecture & Concurrency Strategy

```
 React console ──HTTP──▶ transport/   (Express: validation, status codes; no business logic)
                           │ intents
                           ▼
                        runtime/manager.js   per-junction serial queue, tick loop, commit + dispatch
                           │            │
              pure calls   ▼            ▼  SQL
                        domain/        persistence/db.js   (SQLite, WAL, triggers)
          engine, scoring, invariants
                           │ effects (SEND_COMMAND)
                           ▼  after commit
                        controller/adapter.js   simulated PLC → answers via the same ACK path
```

* **Domain engine** (`server/src/domain`) is framework-agnostic and I/O-free: `step(state, input, config, now) → { state, audit[], effects[], result }`. Time is a parameter (fake clock in tests), it never mutates its input, and it returns *effects* instead of performing them. It has no knowledge of "Junction A": everything is config-driven and junctions are created at runtime.
* **Concurrency** – three layers:
  1. **Per-junction serial queue (actor/mailbox).** Every telemetry event, command, ACK, tick and boot for a junction is a job in one promise chain, run strictly one at a time, so inputs arriving milliseconds apart are linearised and the state machine never sees two at once. Different junctions are independent.
  2. **Optimistic locking** (`junction_state.version`). If another writer changed the row, `commit()` throws `VersionConflict`; the runtime reloads and recomputes (max 3 attempts).
  3. **One transaction** per input: new state + idempotency key + audit rows commit together (all or nothing). Controller effects are executed only *after* the commit succeeds.
* **Idempotency**: `event_id` is the primary key of `processed_keys`; a repeat returns `200 {duplicate:true}`, changes nothing and is audited (`TELEMETRY_DUPLICATE`). Verified by a test firing 50 parallel copies (1 applied). Operator commands accept an optional `request_id` with the same guarantee.
* **No blocking calls**: phase timing is a stored `phaseDeadline`, advanced by a 250 ms tick that is itself a queued input. Delayed ACKs use `setTimeout`. There is no `sleep()` in any request handler.
* **Audit log** is append-only: SQLite triggers abort `UPDATE`/`DELETE` (tested).

## 2. Scheduling & State Machine

**Phases:** `GREEN → YELLOW (5 s) → ALL_RED (2 s) → GREEN`. `assertTransition` rejects everything else (including GREEN→GREEN and GREEN→ALL_RED). The only way to change `desired` signals is the engine's three transition functions, which build signals from `(phase, axis)`.

**Hard invariants (enforced before every state is returned):**
1. `assertSafe(desired)` and `assertSafe(actual)`: if either direction of an axis is GREEN, both directions of the crossing axis must be RED (stricter than the brief: no GREEN+YELLOW across axes either).
2. Clearance sequence and durations as above (config floors refuse anything shorter than 5 s / 2 s).
3. Interlock: `startGreen` throws unless `actual_signals` are **confirmed** ALL_RED by the controller.
4. If the engine ever raises a `SafetyViolation`, the runtime commits nothing from that step and feeds a `FAULT` input that drives the junction to DEGRADED (wind-down to ALL_RED).

**Desired vs actual.** A transition sets `desired_signals` and emits `SEND_COMMAND`. `actual_signals` changes **only** when the controller ACKs that command. A command awaiting a reply has a deadline (`ackTimeoutMs`, 3 s). The UI shows desired as the outer ring and actual as the inner lamp (dashed while unconfirmed).

**Modes and escalation:** `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`, `FAIL_SAFE`.
NACK / OFFLINE / ack-timeout / desired-actual divergence ⇒ `DEGRADED` (wind down GREEN→YELLOW→ALL_RED through the legal sequence, then hold). A **second consecutive fault** ⇒ `FAIL_SAFE` (hold ALL_RED, stop retrying). `RETURN_TO_AUTOMATIC` is refused (`NOT_SAFE_YET`) until the wind-down reached ALL_RED; it then re-syncs with a fresh ALL_RED command and withholds GREEN until the controller confirms it. A late ACK for a timed-out or superseded command is logged (`LATE_ACK_IGNORED`) and ignored.

**Scoring** (deterministic, `domain/scoring.js`), per axis:

```
score = 1.0 × vehicles_waiting
      + Σ priority_weight           EMERGENCY 100 · TRUCK 5 · FORKLIFT 3 · EMPLOYEE_VEHICLE 1
      + 0.5 × oldest_wait_seconds
      + 50 if oldest_wait ≥ 60 s    (starvation protection)
```
The other axis gets the next green only if its score is **strictly higher** than the current one *and* the current green has run ≥ `minGreenMs` (10 s, anti-flapping). Ties keep the current green; when both are idle the choice alternates, then NS. Test: a lone employee vehicle facing constant truck traffic is still served.

**Telemetry rules.** Queues are derived from a vehicle map (`vehicleId → direction, type, arrivedAt`), so they cannot go below 0. Per vehicle the highest applied `sequence_no` is remembered; anything ≤ it is ignored as stale (`TELEMETRY_STALE`), so `CLEARED(seq 2)` arriving before `ARRIVED(seq 1)` leaves the queue empty and the late arrival is discarded. A `CLEARED` for an unknown vehicle is recorded (`CLEARED_WITHOUT_ARRIVAL`), not subtracted.

**Operator policy (documented decisions):**
* *Emergency* preempts everything including MANUAL: immediately YELLOW → ALL_RED → GREEN for the emergency axis (minimum green is ignored; if already green there, it is held). Oldest emergency vehicle is served first. When no emergency vehicle remains, mode returns to AUTOMATIC.
* *Emergency during MANUAL:* the manual session is cancelled (`MANUAL_SUSPENDED_BY_EMERGENCY`); it is **not** resumed afterwards (the operator re-issues if still needed). While an emergency is active, `MANUAL_GREEN_REQUEST` is rejected `409 EMERGENCY_ACTIVE`.
* *Conflicting operators:* the first operator holds the manual lock. A different operator asking for a **different axis** is rejected `409 MANUAL_LOCKED` until the TTL expires or `RETURN_TO_AUTOMATIC`. The same operator may change axis (last write wins); a different operator asking for the **same** axis just refreshes the TTL. Every accept/reject is audited. Any operator may `RETURN_TO_AUTOMATIC` (the safe direction).
* *Manual expiry:* default TTL 60 s (`ttl_seconds` 1–300). On expiry the junction returns to AUTOMATIC (`MANUAL_EXPIRED`). Manual requests retarget even mid-sequence (YELLOW/ALL_RED are never cut short).
* Manual/emergency requests are refused in DEGRADED/FAIL_SAFE; emergency vehicles are still queued and served after recovery.

## 3. Crash Recovery Protocol

*What is persisted:* on every meaningful input, in one transaction: full junction state (mode, phase, deadlines, desired/actual, pending command, vehicle queues, per-vehicle sequence numbers, manual session) + idempotency key + audit rows. Idle ticks are not written. WAL journaling protects the file against a kill mid-write.

*On start* (`manager.start()` → `BOOT` input for every junction loaded from disk):
1. Distrust `actual_signals` (set to UNKNOWN) – the physical controller may have moved on while we were down.
2. Drop the in-flight command (retired as `CRASH`), cancel manual sessions, keep the queues.
3. Enter `DEGRADED (RESTART_RECOVERY)` and wind down through the **legal** sequence: persisted GREEN → YELLOW (5 s) → ALL_RED (2 s); persisted YELLOW → continue to ALL_RED; persisted ALL_RED → re-assert with a fresh clearance period.
4. When the controller ACKs ALL_RED the junction auto-resumes to AUTOMATIC (`RECOVERY_COMPLETE`) and, in the same pass, honours any emergency vehicle still queued. If the controller does not answer, normal escalation applies (DEGRADED → FAIL_SAFE).

*Killed mid-transition:* e.g. killed in YELLOW with an emergency queued: after restart the queues are intact, the junction is DEGRADED/YELLOW, goes ALL_RED, resumes, then serves the emergency axis. Verified manually with `kill -9` and by `api.test.js` (restart test) / `engine.test.js` (boot recovery). A transaction that was not committed simply did not happen; commands whose effect was lost are covered by step 2.

## 4. Assumptions / Questions / Requirement Issues

* **Event payload.** The brief omits `event_type`, `junction_id` and `direction`, but queues are per direction/junction, so they are required. `sequence_no` is interpreted *per vehicle* (works if the producer uses a global counter too, as long as ARRIVED < CLEARED for a vehicle).
* `timestamp` is validated and stored in the audit log, but **wait time uses server receipt time**, so producer clock skew cannot distort scheduling.
* Directions are fixed N/S/E/W with two crossing axes (NS, EW); timings, weights and TTLs are per-junction config. Adding non-orthogonal geometry would need a conflict matrix instead of two axes.
* Vehicles leave the queue only through `VEHICLE_CLEARED` (we do not auto-clear on green). Real sensors would do this.
* A new junction starts all-RED (assumed commissioning state) and is not put through recovery; junctions loaded from disk always are.
* "Direct GREEN→ALL_RED" is also forbidden during faults, so a controller fault from GREEN still winds down via YELLOW (the intent is shown as YELLOW even if the controller is unreachable; hardware fail-safe is assumed).
* Open question: should a manual session resume after an emergency? We chose "no" for safety and simplicity.
* Simulated controller behaviour is in memory (resets to auto-ACK on restart). Single-process deployment is assumed; the version check is the guard if that changes, but the serial queue itself is per process (multi-instance would need DB row locking or a leader per junction).

## 5. Implementation Status & Next Steps

**Done:** REST API (all required endpoints), validation and error mapping; idempotent, out-of-order-safe telemetry; scoring with starvation protection; clearance-sequence state machine with all invariants; emergency preemption and manual arbitration; desired/actual with ACK/NACK/OFFLINE/delayed ACK/timeout → DEGRADED/FAIL_SAFE; per-junction serial queue + optimistic locking + transactional commit; append-only audit with filters; SQLite persistence and crash recovery; dynamic junction creation; React console (live polling, desired-vs-actual intersection, simulation panel, concurrent stress test, filterable audit table, junction switcher/creator, loading/disabled states, error banners); 32 automated tests.

**Partial / not done:**
* MQTT transport (optional) not implemented. The domain/runtime split means an MQTT subscriber can call `manager.submit(...)` unchanged.
* Frontend uses 1 s polling (no SSE/WebSocket) and has no frontend tests; audit filters are server-side only, with no pagination UI (API supports `before_id`).
* PostgreSQL/MySQL not implemented (`persistence/db.js` is the single seam).
* No authentication/authorisation (operator identity is a plain `operator_id` string).

**Next:** SSE push; MQTT adapter; real PLC protocol adapter; per-junction conflict matrix for >2 phases; pedestrian/bay-door interlocks; metrics (queue wait, preemption counts); property-based tests on the engine (random event streams asserting invariants).

## 6. AI / Tool Usage

Claude (Anthropic) was used to design and generate the code, tests, API collection and this README from the assessment brief, and to run the test suite and a browser check of the console. All design decisions above should be read as documented trade-offs that the author reviewed and can explain; run `npm test` to verify behaviour.
