import { Fragment, useState } from "react";
import { CivicApiError } from "../../../api/civic";
import { eciApi, type EciStream } from "../../../api/eci";
import { useT } from "../../../i18n";
import { useCivicT } from "../civicText";
import { ECI_EN, ECI_TE } from "../civicText.eci";
import { Btn, ErrorNote, Field, TextInput, inputCls } from "../ui";
import { Gate, actionError, useGuarded } from "./shared";

const STATUSES = ["not_started", "in_progress", "blocked", "done"] as const;
const REQ = ["open", "in_progress", "done", "dropped"] as const;
const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const EN: Record<string, string> = ECI_EN, TE: Record<string, string> = ECI_TE;
const useEciT = (): ((key: string) => string) => { const { lang } = useT(); return (key) => (lang === "te" ? TE[key] : EN[key]) ?? key; };

/**
 * Election commission officer board (server/civic/eci): four work streams the officer watches, the requirements they carry, budget lines, poll dates
 * and the past elections that are loaded. Everything shown was entered by the officer; empty tables say so. The server decides who may see this.
 */
export default function EciConsole() {
  const c = useCivicT();
  const e = useEciT();
  const over = useGuarded(() => eciApi.overview());
  const reqs = useGuarded(() => eciApi.requirements());
  const bud = useGuarded(() => eciApi.budget());
  const sched = useGuarded(() => eciApi.schedule());
  const hist = useGuarded(() => eciApi.history());
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const reloadAll = () => { over.reload(); reqs.reload(); bud.reload(); sched.reload(); };
  const run = async (fn: () => Promise<unknown>, done = true) => {
    setErr(null); setMsg(null);
    try { await fn(); if (done) setMsg(e("c.eci.saved")); reloadAll(); } catch (x) { setErr(x instanceof CivicApiError && (x.status === 401 || x.status === 403) ? actionError(x, c) : e("c.eci.err")); }
  };

  return (
    <section data-testid="eci-console" aria-labelledby="eci-h" className="space-y-6">
      <div>
        <h3 id="eci-h" className="text-lg font-bold">{e("c.eci.title")}</h3>
        <p className="text-sm">{e("c.eci.intro")}</p>
      </div>
      {msg && <p role="status" className="text-sm font-bold" data-testid="eci-msg">{msg}</p>}
      <ErrorNote msg={err} />

      <Gate state={over.state} onRetry={over.reload}>
        <div className="space-y-3" data-testid="eci-streams">
          <h4 className="font-bold">{e("c.eci.streams")}</h4>
          <div className="grid gap-3 md:grid-cols-2">
            {(over.data?.streams ?? []).map((s) => <Fragment key={s.id}><StreamCard s={s} onSave={(body) => run(() => eciApi.updateStream(s.id, body))} /></Fragment>)}
          </div>
        </div>
      </Gate>

      <Gate state={reqs.state} onRetry={reqs.reload}>
        <div className="space-y-2" data-testid="eci-requirements">
          <h4 className="font-bold">{e("c.eci.requirements")}</h4>
          <AddRequirement onAdd={(b) => run(() => eciApi.addRequirement(b))} />
          {(reqs.data ?? []).length === 0 && <p className="text-sm" data-testid="eci-req-empty">{e("c.eci.noReq")}</p>}
          <ul className="space-y-1">
            {(reqs.data ?? []).map((r) => (
              <li key={r.id} data-testid="eci-req-row" className="border border-black p-2 text-sm break-words space-y-1">
                <strong>{r.title}</strong> <span className="text-xs">({r.scope === "central" ? e("c.eci.scopeCentral") : r.state})</span>
                {r.detail && <span className="block text-xs">{r.detail}</span>}
                <select aria-label={e("c.eci.status")} className={inputCls} value={r.status} onChange={(e) => void run(() => eciApi.setRequirement(r.id, e.target.value))}>
                  {REQ.map((x) => <option key={x} value={x}>{e(`c.eci.rs.${x}`)}</option>)}
                </select>
              </li>
            ))}
          </ul>
        </div>
      </Gate>

      <Gate state={bud.state} onRetry={bud.reload}>
        <div className="space-y-2" data-testid="eci-budget">
          <h4 className="font-bold">{e("c.eci.budgetTitle")}</h4>
          <p className="text-sm" data-testid="eci-budget-total">{e("c.eci.totals")}: {inr(over.data?.budget.planned_inr ?? 0)} / {inr(over.data?.budget.spent_inr ?? 0)}</p>
          <AddBudget onAdd={(b) => run(() => eciApi.addBudget(b))} />
          {(bud.data ?? []).length === 0 && <p className="text-sm">{e("c.eci.noLines")}</p>}
          <ul className="space-y-1">
            {(bud.data ?? []).map((l) => <Fragment key={l.id}><SpentRow label={`${l.label} (${l.scope === "central" ? e("c.eci.scopeCentral") : l.state})`} planned={l.planned_inr} spent={l.spent_inr} onSave={(n) => run(() => eciApi.setSpent(l.id, n))} /></Fragment>)}
          </ul>
        </div>
      </Gate>

      <Gate state={sched.state} onRetry={sched.reload}>
        <div className="space-y-2" data-testid="eci-schedule">
          <h4 className="font-bold">{e("c.eci.scheduleTitle")}</h4>
          <AddDate onAdd={(b) => run(() => eciApi.addSchedule(b))} />
          {(sched.data ?? []).length === 0 && <p className="text-sm">{e("c.eci.noDates")}</p>}
          <ul className="space-y-1">
            {(sched.data ?? []).map((d) => (
              <li key={d.id} data-testid="eci-date-row" className="border border-black p-2 text-sm break-words">
                <strong>{d.on_date}</strong> {d.state} - {d.election}, {d.phase} <span className="text-xs">[{d.status === "announced" ? e("c.eci.announced") : e("c.eci.proposed")}]</span>
                {d.source_url && <a className="block text-xs underline break-all" href={d.source_url} rel="noopener noreferrer">{d.source_url}</a>}
                {d.status !== "announced" && (d.source_url
                  ? <Btn secondary onClick={() => void run(() => eciApi.setSchedule(d.id, "announced"))}>{e("c.eci.announce")}</Btn>
                  : <span className="block text-xs">{e("c.eci.needSource")}</span>)}
              </li>
            ))}
          </ul>
        </div>
      </Gate>

      <Gate state={hist.state} onRetry={hist.reload}>
        <div className="space-y-2" data-testid="eci-history">
          <h4 className="font-bold">{e("c.eci.history")}</h4>
          <p className="text-xs">{hist.data?.note}</p>
          <ul className="space-y-1">
            {(hist.data?.contests ?? []).map((x) => (
              <li key={`${x.state}${x.type}${x.year}`} data-testid="eci-contest" className="border border-black p-2 text-sm break-words">
                <strong>{x.label}</strong>: {x.seats} {e("c.eci.seats")}{x.avgTurnoutPct !== null ? `, ${e("c.eci.turnout")} ${x.avgTurnoutPct}%` : ""}
                <span className="block text-xs">{e("c.eci.wins")}: {x.topParties.map((p) => `${p.party} ${p.seats}`).join(", ")}</span>
              </li>
            ))}
          </ul>
          <div data-testid="eci-ward" className="border border-black p-2 text-sm space-y-1">
            <strong>{e("c.eci.ward")}</strong>: {e("c.eci.wardNone")}
            <span className="block text-xs">{hist.data?.ward_level.reason}</span>
            <span className="block text-xs">{e("c.eci.wardPending")}</span>
            <ul className="list-disc pl-5 text-xs">{(hist.data?.ward_level.pending_approval ?? []).map((p) => <li key={p}>{p}</li>)}</ul>
          </div>
        </div>
      </Gate>
    </section>
  );
}

function StreamCard({ s, onSave }: { s: EciStream; onSave: (b: { owner?: string; status?: string; progress?: number; note?: string }) => Promise<void> }) {
  const e = useEciT();
  const [owner, setOwner] = useState(s.owner ?? "");
  const [status, setStatus] = useState(s.status);
  const [progress, setProgress] = useState(String(s.progress));
  const [note, setNote] = useState("");
  const log = useGuarded(() => eciApi.log(s.id));
  const id = `eci-${s.id}`;
  return (
    <div data-testid={`eci-stream-${s.id}`} className="border border-black p-3 space-y-2">
      <strong>{e(`c.eci.${s.id}`)}</strong>
      <p className="text-xs">{s.requirements_open} {e("c.eci.reqOpen")}, {s.requirements_done} {e("c.eci.reqDone")}</p>
      <div className="h-2 border border-black" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.progress} aria-label={e("c.eci.progress")}><div className="h-full bg-black" style={{ width: `${s.progress}%` }} /></div>
      <Field id={`${id}-owner`} label={e("c.eci.owner")}><TextInput id={`${id}-owner`} value={owner} onChange={(e) => setOwner(e.target.value)} maxLength={80} /></Field>
      <Field id={`${id}-status`} label={e("c.eci.status")}>
        <select id={`${id}-status`} className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>{STATUSES.map((x) => <option key={x} value={x}>{e(`c.eci.st.${x}`)}</option>)}</select>
      </Field>
      <Field id={`${id}-progress`} label={e("c.eci.progress")}><TextInput id={`${id}-progress`} inputMode="numeric" value={progress} onChange={(e) => setProgress(e.target.value)} /></Field>
      <Field id={`${id}-note`} label={e("c.eci.note")}><TextInput id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /></Field>
      <Btn data-testid={`eci-save-${s.id}`} onClick={() => void onSave({ owner, status, progress: Number(progress), note: note || undefined }).then(() => { setNote(""); log.reload(); })}>{e("c.eci.save")}</Btn>
      <div className="text-xs">
        <strong>{e("c.eci.log")}</strong>
        {log.state === "ok" && (log.data ?? []).length === 0 && <p>{e("c.eci.noLog")}</p>}
        <ul>{(log.data ?? []).slice(0, 3).map((l) => <li key={l.seq} className="break-words">{l.at.slice(0, 10)}: {l.note}</li>)}</ul>
      </div>
    </div>
  );
}

function AddRequirement({ onAdd }: { onAdd: (b: { scope: string; state?: string; title: string; detail?: string }) => Promise<void> }) {
  const e = useEciT();
  const [scope, setScope] = useState("central"); const [state, setState] = useState("AP"); const [title, setTitle] = useState(""); const [detail, setDetail] = useState("");
  return (
    <form className="space-y-2 border border-black p-2" onSubmit={(e) => { e.preventDefault(); void onAdd({ scope, state: scope === "state" ? state : undefined, title, detail: detail || undefined }).then(() => { setTitle(""); setDetail(""); }); }}>
      <Field id="eci-rscope" label={e("c.eci.scope")}><select id="eci-rscope" className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}><option value="central">{e("c.eci.scopeCentral")}</option><option value="state">{e("c.eci.scopeState")}</option></select></Field>
      {scope === "state" && <Field id="eci-rstate" label={e("c.eci.pickState")}><select id="eci-rstate" className={inputCls} value={state} onChange={(e) => setState(e.target.value)}><option>AP</option><option>TG</option></select></Field>}
      <Field id="eci-rtitle" label={e("c.eci.reqTitle")}><TextInput id="eci-rtitle" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} /></Field>
      <Field id="eci-rdetail" label={e("c.eci.reqDetail")}><TextInput id="eci-rdetail" value={detail} onChange={(e) => setDetail(e.target.value)} maxLength={1000} /></Field>
      <button type="submit" data-testid="eci-add-req" className="min-h-[44px] px-4 py-2 text-sm font-bold border border-black bg-black text-white" disabled={title.trim().length < 3}>{e("c.eci.addReq")}</button>
    </form>
  );
}

function AddBudget({ onAdd }: { onAdd: (b: { scope: string; state?: string; label: string; planned_inr: number }) => Promise<void> }) {
  const e = useEciT();
  const [scope, setScope] = useState("central"); const [state, setState] = useState("AP"); const [label, setLabel] = useState(""); const [planned, setPlanned] = useState("");
  return (
    <form className="space-y-2 border border-black p-2" onSubmit={(e) => { e.preventDefault(); void onAdd({ scope, state: scope === "state" ? state : undefined, label, planned_inr: Number(planned) }).then(() => { setLabel(""); setPlanned(""); }); }}>
      <Field id="eci-bscope" label={e("c.eci.scope")}><select id="eci-bscope" className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}><option value="central">{e("c.eci.scopeCentral")}</option><option value="state">{e("c.eci.scopeState")}</option></select></Field>
      {scope === "state" && <Field id="eci-bstate" label={e("c.eci.pickState")}><select id="eci-bstate" className={inputCls} value={state} onChange={(e) => setState(e.target.value)}><option>AP</option><option>TG</option></select></Field>}
      <Field id="eci-blabel" label={e("c.eci.line")}><TextInput id="eci-blabel" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={200} /></Field>
      <Field id="eci-bplanned" label={e("c.eci.planned")}><TextInput id="eci-bplanned" inputMode="numeric" value={planned} onChange={(e) => setPlanned(e.target.value)} /></Field>
      <button type="submit" data-testid="eci-add-budget" className="min-h-[44px] px-4 py-2 text-sm font-bold border border-black bg-black text-white" disabled={label.trim().length < 3 || !/^\d+$/.test(planned)}>{e("c.eci.addLine")}</button>
    </form>
  );
}

function SpentRow({ label, planned, spent, onSave }: { label: string; planned: number; spent: number; onSave: (n: number) => Promise<void> }) {
  const e = useEciT();
  const [v, setV] = useState(String(spent));
  return (
    <li data-testid="eci-budget-row" className="border border-black p-2 text-sm break-words space-y-1">
      <strong>{label}</strong> - {e("c.eci.planned")}: {inr(planned)}; {e("c.eci.spent")}: {inr(spent)}
      <div className="flex gap-2"><input aria-label={e("c.eci.spent")} className={inputCls} inputMode="numeric" value={v} onChange={(e) => setV(e.target.value)} /><Btn secondary disabled={!/^\d+$/.test(v)} onClick={() => void onSave(Number(v))}>{e("c.eci.save")}</Btn></div>
    </li>
  );
}

function AddDate({ onAdd }: { onAdd: (b: { state: string; election: string; phase: string; on_date: string; source_url?: string }) => Promise<void> }) {
  const e = useEciT();
  const [state, setState] = useState("AP"); const [election, setElection] = useState(""); const [phase, setPhase] = useState(""); const [on, setOn] = useState(""); const [src, setSrc] = useState("");
  return (
    <form className="space-y-2 border border-black p-2" onSubmit={(e) => { e.preventDefault(); void onAdd({ state, election, phase, on_date: on, source_url: src || undefined }).then(() => { setElection(""); setPhase(""); setOn(""); setSrc(""); }); }}>
      <Field id="eci-dstate" label={e("c.eci.pickState")}><select id="eci-dstate" className={inputCls} value={state} onChange={(e) => setState(e.target.value)}><option>AP</option><option>TG</option></select></Field>
      <Field id="eci-delection" label={e("c.eci.election")}><TextInput id="eci-delection" value={election} onChange={(e) => setElection(e.target.value)} maxLength={80} /></Field>
      <Field id="eci-dphase" label={e("c.eci.phase")}><TextInput id="eci-dphase" value={phase} onChange={(e) => setPhase(e.target.value)} maxLength={80} /></Field>
      <Field id="eci-ddate" label={e("c.eci.date")}><TextInput id="eci-ddate" value={on} onChange={(e) => setOn(e.target.value)} placeholder="YYYY-MM-DD" /></Field>
      <Field id="eci-dsrc" label={e("c.eci.source")}><TextInput id="eci-dsrc" value={src} onChange={(e) => setSrc(e.target.value)} maxLength={300} /></Field>
      <button type="submit" data-testid="eci-add-date" className="min-h-[44px] px-4 py-2 text-sm font-bold border border-black bg-black text-white" disabled={election.trim().length < 3 || phase.trim().length < 3 || !/^\d{4}-\d{2}-\d{2}$/.test(on)}>{e("c.eci.addDate")}</button>
    </form>
  );
}
