import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, nextSeq, uid } from './api.js';
import Intersection from './Intersection.jsx';

const DIRS = ['N', 'S', 'E', 'W'];
const VTYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'];
const TYPES = [
  'VEHICLE_ARRIVED', 'VEHICLE_CLEARED', 'TELEMETRY_STALE', 'TELEMETRY_DUPLICATE', 'CLEARED_WITHOUT_ARRIVAL',
  'PHASE_CHANGE', 'MODE_CHANGE', 'EMERGENCY_PREEMPT', 'EMERGENCY_CLEARED', 'MANUAL_SUSPENDED_BY_EMERGENCY', 'MANUAL_EXPIRED',
  'COMMAND_ACCEPTED', 'COMMAND_REJECTED', 'CONTROLLER_COMMAND_SENT', 'CONTROLLER_ACK', 'CONTROLLER_NACK', 'CONTROLLER_OFFLINE',
  'CONTROLLER_TIMEOUT', 'LATE_ACK_IGNORED', 'DEGRADED_ENTERED', 'FAIL_SAFE_ENTERED', 'RECOVERY_STARTED', 'RECOVERY_COMPLETE', 'SAFETY_FAULT',
];
const secs = (ms) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)}s`);

export default function App() {
  const [junctions, setJunctions] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [history, setHistory] = useState([]);
  const [filters, setFilters] = useState({ event_type: '', direction: '', mode: '' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(new Set());
  const [notes, setNotes] = useState([]); // results of the last action(s)
  const [loaded, setLoaded] = useState(false);
  const selRef = useRef(null);
  selRef.current = selected;

  const fail = (e) => setError(e);

  // ---- live updates: polling (1s state, 2s history, 3s junction list) ----
  const refreshState = useCallback(async () => {
    try {
      const list = await api.junctions();
      setJunctions(list.junctions);
      const id = selRef.current ?? list.junctions[0]?.id;
      if (id && !selRef.current) setSelected(id);
      if (id) setDetail(await api.junction(id));
      setError((e) => (e?.code === 'OFFLINE' ? null : e));
      setLoaded(true);
    } catch (e) { fail(e); setLoaded(true); }
  }, []);
  const refreshHistory = useCallback(async () => {
    if (!selRef.current) return;
    try { setHistory((await api.history(selRef.current, filters)).items); } catch (e) { if (e.code === 'OFFLINE') fail(e); }
  }, [filters]);

  useEffect(() => { refreshState(); const t = setInterval(refreshState, 1000); return () => clearInterval(t); }, [refreshState]);
  useEffect(() => { refreshHistory(); const t = setInterval(refreshHistory, 2000); return () => clearInterval(t); }, [refreshHistory, selected]);

  // run an action with a busy flag; surface failures as banners instead of crashing
  const run = async (key, fn) => {
    setBusy((b) => new Set(b).add(key));
    try { const r = await fn(); await refreshState(); refreshHistory(); return r; }
    catch (e) { fail(e); }
    finally { setBusy((b) => { const n = new Set(b); n.delete(key); return n; }); }
  };

  const state = detail?.state;
  const id = selected;
  const behavior = detail?.controller_behavior;
  const telemetry = (o) => api.telemetry({ junction_id: id, event_id: uid(), timestamp: new Date().toISOString(), sequence_no: nextSeq(), ...o });

  const addVehicle = (direction, vehicle_type) =>
    run(`arrive-${direction}-${vehicle_type}`, () => telemetry({ event_type: 'VEHICLE_ARRIVED', vehicle_id: `${vehicle_type[0]}${direction}-${Math.random().toString(36).slice(2, 6)}`, vehicle_type, direction }));
  const clearVehicle = (v) => run(`clear-${v.vehicle_id}`, () => telemetry({ event_type: 'VEHICLE_CLEARED', vehicle_id: v.vehicle_id, vehicle_type: v.vehicle_type, direction: v.direction }));
  const command = (c) => run(`cmd-${c.type}`, async () => {
    try { const r = await api.command(id, c); setNotes([`${c.type}: accepted`]); return r; }
    catch (e) { if (e.status === 409) { setNotes([`${c.type} rejected: ${e.message}`]); return null; } throw e; }
  });
  const ack = (status, delay_ms) => run(`ack-${status}`, async () => {
    try { await api.ack({ junction_id: id, status, delay_ms }); setNotes([`Controller ${status}${delay_ms ? ` scheduled in ${delay_ms / 1000}s` : ' sent'}`]); }
    catch (e) { if (e.status === 409) setNotes([e.message]); else throw e; }
  });

  const stress = () => run('stress', async () => {
    const dupe = { junction_id: id, event_id: uid(), timestamp: new Date().toISOString(), sequence_no: nextSeq(), event_type: 'VEHICLE_ARRIVED', vehicle_id: `stress-truck-${Date.now() % 10000}`, vehicle_type: 'TRUCK', direction: 'N' };
    const calls = [
      ['Truck arrives (N)', () => api.telemetry(dupe)],
      ['Emergency arrives (E)', () => telemetry({ event_type: 'VEHICLE_ARRIVED', vehicle_id: `stress-amb-${Date.now() % 10000}`, vehicle_type: 'EMERGENCY', direction: 'E' })],
      ['Manual green request (S)', () => api.command(id, { type: 'MANUAL_GREEN_REQUEST', direction: 'S', operator_id: 'stress-test' }).catch((e) => e)],
      ['Same truck event again', () => api.telemetry(dupe)],
      ['Forklift arrives (W)', () => telemetry({ event_type: 'VEHICLE_ARRIVED', vehicle_id: `stress-fork-${Date.now() % 10000}`, vehicle_type: 'FORKLIFT', direction: 'W' })],
    ];
    const results = await Promise.all(calls.map(([, f]) => f().then((r) => r, (e) => e)));
    setNotes(results.map((r, i) => {
      const outcome = r?.status === 409 ? `rejected (${r.body?.code})` : r?.duplicate ? 'ignored as duplicate' : r?.message ? `error: ${r.message}` : r?.accepted ? 'accepted' : (r?.status ?? 'ok');
      return `${calls[i][0]} → ${outcome}`;
    }));
  });

  const createJunction = (name) => run('create', async () => {
    const r = await api.createJunction(name);
    setSelected(r.junction.id);
    selRef.current = r.junction.id;
    setNotes([`Created ${r.junction.name}`]);
  });

  const anyBusy = (prefix) => [...busy].some((k) => k.startsWith(prefix));
  const degraded = state && ['DEGRADED', 'FAIL_SAFE'].includes(state.mode);

  return (
    <div className="shell">
      <header className="topbar">
        <h1>Bay Interlock Console</h1>
        <span className={`live ${error?.code === 'OFFLINE' ? 'down' : ''}`}>{error?.code === 'OFFLINE' ? 'Backend offline' : 'Live, refreshing every second'}</span>
      </header>

      {error && (
        <div className="banner" role="alert">
          <strong>{error.code === 'OFFLINE' ? 'Backend offline.' : error.status === 400 ? 'Request refused.' : 'Something went wrong.'}</strong> {error.message}
          {error.details && <ul>{error.details.map((d) => <li key={d}>{d}</li>)}</ul>}
          <button className="link" onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <aside className="rail">
        <h2>Junctions</h2>
        {!loaded && <p className="muted">Loading junctions…</p>}
        {loaded && junctions.length === 0 && !error && <p className="muted">No junctions yet. Create one below.</p>}
        <ul className="junctions">
          {junctions.map((j) => (
            <li key={j.id}>
              <button className={j.id === selected ? 'jbtn on' : 'jbtn'} onClick={() => { setSelected(j.id); selRef.current = j.id; setDetail(null); setNotes([]); }}>
                <span>{j.name}</span>
                <span className={`pill m-${j.mode}`}>{j.mode}</span>
              </button>
            </li>
          ))}
        </ul>
        <NewJunction busy={busy.has('create')} onCreate={createJunction} />
      </aside>

      <main className="stage">
        {!state ? (
          <p className="muted pad">{loaded ? 'Select a junction to see its live state.' : 'Loading…'}</p>
        ) : (
          <>
            <section className="plan-wrap">
              <div className="plan-head">
                <h2>{detail.junction.name}</h2>
                <span className={`pill big m-${state.mode}`}>{state.mode}</span>
              </div>
              <Intersection state={state} />
              <p className="legend"><i className="ring" /> outer ring: commanded &nbsp; <i className="dot" /> inner lamp: confirmed by controller &nbsp; dashed ring: waiting for confirmation</p>
            </section>

            <section className="facts">
              <Fact label="Phase" value={`${state.phase}${state.active_axis ? ` · ${state.active_axis}` : ''}`} sub={state.phase_remaining_ms != null ? `${secs(state.phase_remaining_ms)} left` : `green for ${secs(state.phase_elapsed_ms)}`} />
              <Fact label="Controller" value={state.controller.status} sub={state.pending_command ? `awaiting reply to ${state.pending_command.id} (${secs(state.pending_command.ack_remaining_ms)})` : state.controller.lastError ?? 'no command pending'} warn={state.controller.status !== 'ONLINE'} />
              <Fact label="Priority score" value={`NS ${state.scores.NS.total} · EW ${state.scores.EW.total}`} sub={state.next_axis ? `next: ${state.next_axis}` : 'higher score gets the next green'} />
              <Fact label="Manual override" value={state.manual ? `${state.manual.axis} by ${state.manual.operatorId}` : 'none'} sub={state.manual ? `expires in ${secs(state.manual.remaining_ms)}` : ' '} />
              {degraded && <Fact label="Fault" value={state.degraded_reason ?? 'unknown'} sub="Holding ALL_RED. Use Return to automatic when the junction is ALL_RED." warn />}
            </section>

            <section className="panel">
              <h2>Simulate traffic</h2>
              <div className="row">
                {DIRS.map((dir) => (
                  <div key={dir} className="dirbox">
                    <b>{dir}</b>
                    {VTYPES.map((t) => (
                      <button key={t} className={t === 'EMERGENCY' ? 'sm em' : 'sm'} disabled={busy.has(`arrive-${dir}-${t}`)} onClick={() => addVehicle(dir, t)} title={`Vehicle arrives from ${dir}`}>
                        {t === 'EMPLOYEE_VEHICLE' ? 'Employee' : t[0] + t.slice(1).toLowerCase()}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
              <h3>Waiting vehicles</h3>
              {state.vehicles.length === 0 ? <p className="muted">Nobody is waiting. Add a vehicle above.</p> : (
                <ul className="veh">
                  {state.vehicles.map((v) => (
                    <li key={v.vehicle_id}>
                      <span><b>{v.direction}</b> {v.vehicle_type.toLowerCase().replace('_', ' ')} <span className="muted">{v.vehicle_id} · {secs(v.waiting_ms)}</span></span>
                      <button className="sm" disabled={busy.has(`clear-${v.vehicle_id}`)} onClick={() => clearVehicle(v)}>Clear</button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="panel">
              <h2>Operator control</h2>
              <div className="row">
                {DIRS.map((dir) => (
                  <button key={dir} disabled={anyBusy('cmd-')} onClick={() => command({ type: 'MANUAL_GREEN_REQUEST', direction: dir, operator_id: 'console', ttl_seconds: 60 })}>Green for {dir}</button>
                ))}
                <button className="ghost" disabled={anyBusy('cmd-')} onClick={() => command({ type: 'RETURN_TO_AUTOMATIC', operator_id: 'console' })}>Return to automatic</button>
              </div>
              <h3>Simulated controller</h3>
              <div className="row">
                <label>Behaviour
                  <select value={behavior?.mode ?? 'AUTO_ACK'} onChange={(e) => run('beh', () => api.behavior(id, { mode: e.target.value }))}>
                    <option value="AUTO_ACK">Answers ACK automatically</option>
                    <option value="MANUAL">Silent (I will answer)</option>
                    <option value="AUTO_NACK">Rejects every command</option>
                    <option value="AUTO_OFFLINE">Reports offline</option>
                  </select>
                </label>
                <button disabled={anyBusy('ack-') || !state.pending_command} onClick={() => ack('ACK')}>ACK</button>
                <button disabled={anyBusy('ack-') || !state.pending_command} onClick={() => ack('NACK')}>NACK</button>
                <button disabled={anyBusy('ack-') || !state.pending_command} onClick={() => ack('OFFLINE')}>Offline</button>
                <button disabled={anyBusy('ack-') || !state.pending_command} onClick={() => ack('ACK', 2000)}>ACK in 2s</button>
              </div>
              {!state.pending_command && <p className="muted">Response buttons enable when a command is waiting for the controller.</p>}
              <div className="stress">
                <button className="hazard" disabled={busy.has('stress')} onClick={stress}>{busy.has('stress') ? 'Firing…' : 'Concurrent stress test'}</button>
                <span className="muted">Fires 5 requests at once: truck, emergency, manual override, a repeated event, forklift.</span>
              </div>
              {notes.length > 0 && <ul className="notes" aria-live="polite">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
            </section>

            <section className="panel wide">
              <h2>Audit history</h2>
              <div className="row filters">
                <label>Event<select value={filters.event_type} onChange={(e) => setFilters({ ...filters, event_type: e.target.value })}><option value="">All events</option>{TYPES.map((t) => <option key={t}>{t}</option>)}</select></label>
                <label>Direction<select value={filters.direction} onChange={(e) => setFilters({ ...filters, direction: e.target.value })}><option value="">All</option>{DIRS.map((d) => <option key={d}>{d}</option>)}</select></label>
                <label>Mode<select value={filters.mode} onChange={(e) => setFilters({ ...filters, mode: e.target.value })}><option value="">All</option>{MODES.map((m) => <option key={m}>{m}</option>)}</select></label>
              </div>
              <div className="tablewrap">
                <table>
                  <thead><tr><th>Time</th><th>Event</th><th>Dir</th><th>Mode</th><th>Vehicle</th><th>Details</th></tr></thead>
                  <tbody>
                    {history.length === 0 && <tr><td colSpan="6" className="muted">No entries match these filters.</td></tr>}
                    {history.map((h) => (
                      <tr key={h.id}>
                        <td>{h.time.slice(11, 23)}</td><td><b>{h.type}</b></td><td>{h.direction ?? ''}</td><td><span className={`pill m-${h.mode}`}>{h.mode}</span></td><td>{h.vehicle_id ?? ''}</td>
                        <td className="det">{summary(h.data)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  );
}

function summary(d) {
  const s = JSON.stringify(d);
  return s.length > 140 ? s.slice(0, 140) + '…' : s === '{}' ? '' : s;
}

function Fact({ label, value, sub, warn }) {
  return (
    <div className={warn ? 'fact warn' : 'fact'}>
      <span className="fl">{label}</span>
      <span className="fv">{value}</span>
      <span className="fs">{sub}</span>
    </div>
  );
}

function NewJunction({ onCreate, busy }) {
  const [name, setName] = useState('');
  return (
    <form className="newj" onSubmit={(e) => { e.preventDefault(); if (name.trim()) { onCreate(name.trim()); setName(''); } }}>
      <label>New junction
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Junction B" maxLength={60} />
      </label>
      <button disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create junction'}</button>
    </form>
  );
}
