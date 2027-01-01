/**
 * The field volunteer's Civic screen: a top menu of folders, each with its own screens. Registering a citizen is a three-step flow.
 * Only the full site loads this (App hands it to CivicHome), so the small lite bundle keeps the plain tabs.
 * The rules are unchanged: the volunteer never sees or sets anyone's PIN, and the server decides what is allowed.
 */
import { useCallback, useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { civicIdentityApi, errKind, type EnrolmentRow, type MePerson } from "../../api/civic";
import { useT } from "../../i18n";
import AddPhone from "../civic/AddPhone";
import AssistedEntry from "../civic/AssistedEntry";
import AssistedSegment from "../civic/AssistedSegment";
import { ConsultationsLink, NotifyLink, ScopeLink, SurveysLink } from "../civic/CrossLinks";
import HouseholdPage from "../civic/HouseholdPage";
import IssueFeed from "../civic/IssueFeed";
import IssueReport from "../civic/IssueReport";
import MyReports from "../civic/MyReports";
import OfficerApply from "../civic/OfficerApply";
import ResidenceFlow from "../civic/ResidenceFlow";
import SessionsPage from "../civic/SessionsPage";
import TierBadge from "../civic/TierBadge";
import ConsolesHub from "../civic/consoles/ConsolesHub";
import { useCivicT, type CivicKey } from "../civic/civicText";
import { Btn, ErrorNote, Field, TextInput, inputCls } from "../civic/ui";

const TEXT = {
  en: {
    menu: "Volunteer menu", fRegister: "Register people", fIssues: "Issues", fHousehold: "Household", fMore: "More",
    register: "New registration", confirm: "Confirm neighbours", people: "My registrations",
    step: "Step", of: "of", s1: "Mobile number", s2: "Who they are", s3: "Check and send", next: "Next", back: "Back",
    s3Help: "They get a code on their own phone and choose their own PIN. You never see it.", another: "Register another", seeAll: "See my registrations",
    total: "Total", pending: "Waiting for them", activated: "Joined", other: "Cancelled or expired",
  },
  te: {
    menu: "వాలంటీర్ మెనూ", fRegister: "ప్రజల నమోదు", fIssues: "సమస్యలు", fHousehold: "కుటుంబం", fMore: "మరిన్ని",
    register: "కొత్త నమోదు", confirm: "పొరుగువారి నిర్ధారణ", people: "నా నమోదులు",
    step: "దశ", of: "/", s1: "మొబైల్ నంబర్", s2: "వారు ఎవరు", s3: "సరిచూసి పంపండి", next: "తర్వాత", back: "వెనుకకు",
    s3Help: "వారి ఫోన్‌కే కోడ్ వెళ్తుంది, వారే తమ PIN ఎంచుకుంటారు. అది మీకు కనిపించదు.", another: "మరొకరిని నమోదు చేయండి", seeAll: "నా నమోదులు చూడండి",
    total: "మొత్తం", pending: "వారి కోసం వేచి ఉంది", activated: "చేరారు", other: "రద్దు లేదా గడువు ముగిసింది",
  },
} as const;

const FOLDERS = [
  { id: "fRegister", items: ["register", "confirm", "people"] },
  { id: "fIssues", items: ["report", "mine"] },
  { id: "fHousehold", items: ["household"] },
  { id: "fMore", items: ["account", "explore", "roles"] },
] as const;
type Screen = (typeof FOLDERS)[number]["items"][number];
const SCREENS: Screen[] = FOLDERS.flatMap((f) => [...f.items]);
const OWN: Screen[] = ["register", "confirm", "people"];
const KEY = "pp-civic-vtab";
const readScreen = (): Screen => { try { const v = sessionStorage.getItem(KEY); return SCREENS.find((s) => s === v) ?? "register"; } catch { return "register"; } };

/** Screens stay mounted (drafts and data survive moving around) but only the chosen one shows. */
function Panel({ id, screen, children }: { id: Screen; screen: Screen; children: ReactNode }) {
  return <section role="tabpanel" id={`civic-panel-${id}`} aria-labelledby={`civic-tab-${id}`} data-testid={`civic-panel-${id}`} hidden={screen !== id} className="space-y-6">{children}</section>;
}

interface Req { personId: string; label: string; village: string }

/** WCAG 2.2 AA target size, as on the rest of the Civic page. */
const TARGET_CSS = ".civic-root button,.civic-root select,.civic-root input:not([type=checkbox]):not([type=radio]),.civic-root textarea{min-height:44px;min-width:44px}.civic-root input[type=checkbox],.civic-root input[type=radio]{width:24px;height:24px}.civic-root label{min-height:24px}";

export default function VolunteerHome({ token, initial, photoSection }: { token: string; initial: MePerson; photoSection?: ReactNode }) {
  const [me, setMe] = useState<MePerson>(initial);
  const refreshMe = useCallback(() => { civicIdentityApi.me().then(setMe).catch(() => { /* keep what we have */ }); }, []);
  const c = useCivicT();
  const { lang } = useT();
  const x = TEXT[lang === "te" ? "te" : "en"];
  const [screen, setScreen] = useState<Screen>(readScreen);
  const [tick, setTick] = useState(0);
  const folder = FOLDERS.find((f) => (f.items as readonly Screen[]).includes(screen))!;
  const title = (s: Screen) => (OWN.includes(s) ? x[s as "register"] : c(`c.tab.${s}` as CivicKey));

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [phone, setPhone] = useState("");
  const [context, setContext] = useState<"household" | "shg">("household");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [reqs, setReqs] = useState<Req[] | null>(null);
  const [manual, setManual] = useState("");
  const [mine, setMine] = useState<EnrolmentRow[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const loadReqs = useCallback(() => { civicIdentityApi.attestRequests().then(setReqs).catch(() => setReqs([])); }, []);
  const loadMine = useCallback(() => { civicIdentityApi.listEnrolments().then(setMine).catch(() => setMine([])); }, []);
  useEffect(() => { loadReqs(); loadMine(); }, [loadReqs, loadMine]);

  const go = (s: Screen) => { setScreen(s); setMsg(null); setErr(null); try { sessionStorage.setItem(KEY, s); } catch { /* ignore */ } };
  const onKey = (e: KeyboardEvent) => {
    const i = SCREENS.indexOf(screen), n = SCREENS.length;
    const next = e.key === "ArrowRight" ? SCREENS[(i + 1) % n] : e.key === "ArrowLeft" ? SCREENS[(i + n - 1) % n] : e.key === "Home" ? SCREENS[0] : e.key === "End" ? SCREENS[n - 1] : null;
    if (!next) return;
    e.preventDefault(); go(next);
    requestAnimationFrame(() => document.getElementById(`civic-tab-${next}`)?.focus());
  };
  const fail = (e: unknown) => {
    const k = errKind(e);
    setErr(k === "forbidden" ? c("c.att.notVolunteer") : k === "limited" ? c("c.att.limitDay") : k === "conflict" ? c("c.att.same") : c("c.error"));
  };
  const send = async () => {
    setBusy(true); setErr(null);
    try { await civicIdentityApi.enrolAdult({ phone, context, label: label.trim() || undefined }); setStep(4); setPhone(""); setLabel(""); loadMine(); } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const confirm = async (id: string) => {
    setErr(null); setMsg(null);
    try { const r = await civicIdentityApi.attest(id); setMsg(`${c("c.att.confirmed")}: ${r.attestors}`); setManual(""); loadReqs(); } catch (e) { fail(e); }
  };
  const ctxName = (k: string) => c(k === "shg" ? "c.att.ctxShg" : "c.att.ctxHousehold");
  const count = (st: string) => mine.filter((e) => e.status === st).length;
  const counts: [string, string, number][] = [["total", x.total, mine.length], ["pending", x.pending, count("pending")], ["activated", x.activated, count("activated")], ["other", x.other, mine.length - count("pending") - count("activated")]];

  return (
    <div data-testid="civic-home" className="civic-root space-y-4 max-w-3xl mx-auto w-full overflow-x-hidden">
      <style>{TARGET_CSS}</style>
      <header className="space-y-2">
        <h1 className="text-2xl font-bold break-words">{c("c.title")}</h1>
        <p data-testid="civic-signed-in" role="status" className="text-sm">{c("c.welcome")}</p>
      </header>
      <TierBadge tier={me.tier} withHint />
      {photoSection}
      <nav aria-label={x.menu} data-testid="civic-tabs" className="border border-black">
        <div role="group" aria-label={x.menu} className="grid grid-cols-2 sm:grid-cols-4">
          {FOLDERS.map((f) => (
            <button key={f.id} type="button" data-testid={`civic-folder-${f.id}`} aria-pressed={folder.id === f.id} onClick={() => go(f.items[0])}
              className={`min-h-[44px] px-2 py-2 text-sm font-bold border border-black ${folder.id === f.id ? "bg-black text-white" : "bg-white text-black"}`}>
              {x[f.id]}
            </button>
          ))}
        </div>
        <div role="tablist" aria-label={x[folder.id]} className="flex flex-wrap gap-1 p-1" onKeyDown={onKey}>
          {folder.items.map((s) => (
            <button key={s} type="button" role="tab" id={`civic-tab-${s}`} data-testid={`civic-tab-${s}`} aria-selected={screen === s} aria-controls={`civic-panel-${s}`} tabIndex={screen === s ? 0 : -1} onClick={() => go(s)}
              className={`min-h-[44px] px-3 py-2 text-sm font-bold border-b-4 ${screen === s ? "border-black" : "border-transparent"}`}>
              {title(s)}
            </button>
          ))}
        </div>
      </nav>

      <div data-testid="attestation" hidden={folder.id !== "fRegister"} className="space-y-4 max-w-md">
        <p data-testid="att-two" className="border border-black bg-[#FAF8F5] p-3 text-sm">{c("c.att.two")}</p>
        <Panel id="register" screen={screen}>
          <h2 className="text-xl font-bold">{c("c.att.enrolTitle")}</h2>
          {step < 4 && (
            <ol className="flex gap-1 text-xs" aria-label={`${x.step} ${step} ${x.of} 3`}>
              {[x.s1, x.s2, x.s3].map((s, i) => <li key={s} aria-current={step === i + 1 ? "step" : undefined} className={`flex-1 border-t-4 pt-1 ${step >= i + 1 ? "border-black font-bold" : "border-black/20"}`}>{i + 1}. {s}</li>)}
            </ol>
          )}
          {step === 1 && (
            <div className="space-y-3">
              <p className="text-sm">{c("c.att.enrolNote")}</p>
              <Field id="enrol-phone" label={c("c.phone")}>
                <TextInput id="enrol-phone" data-testid="enrol-phone" type="tel" inputMode="numeric" autoComplete="off" maxLength={10} value={phone} onChange={(e) => setPhone(e.target.value.replace(/\D/g, ""))} />
              </Field>
              <Btn data-testid="enrol-next" disabled={phone.length !== 10} onClick={() => setStep(2)}>{x.next}</Btn>
            </div>
          )}
          {step === 2 && (
            <div className="space-y-3">
              <Field id="enrol-context" label={c("c.att.context")}>
                <select id="enrol-context" data-testid="enrol-context" className={inputCls} value={context} onChange={(e) => setContext(e.target.value as "household" | "shg")}>
                  <option value="household">{c("c.att.ctxHousehold")}</option>
                  <option value="shg">{c("c.att.ctxShg")}</option>
                </select>
              </Field>
              <Field id="enrol-label" label={c("c.att.label")}><TextInput id="enrol-label" data-testid="enrol-label" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
              <div className="flex gap-2"><Btn secondary onClick={() => setStep(1)}>{x.back}</Btn><Btn data-testid="enrol-next" onClick={() => setStep(3)}>{x.next}</Btn></div>
            </div>
          )}
          {step === 3 && (
            <div className="space-y-3">
              <dl className="border border-black p-3 text-sm space-y-1">
                <div><dt className="inline font-bold">{c("c.phone")}: </dt><dd className="inline">{phone}</dd></div>
                <div><dt className="inline font-bold">{c("c.att.context")}: </dt><dd className="inline">{ctxName(context)}</dd></div>
                {label.trim() && <div><dt className="inline font-bold">{c("c.att.label")}: </dt><dd className="inline break-words">{label.trim()}</dd></div>}
              </dl>
              <p className="text-sm">{x.s3Help}</p>
              <div className="flex gap-2"><Btn secondary onClick={() => setStep(2)}>{x.back}</Btn><Btn data-testid="enrol-send" disabled={busy} onClick={() => void send()}>{c("c.att.enrolSend")}</Btn></div>
            </div>
          )}
          {step === 4 && (
            <div className="space-y-3">
              <p role="status" data-testid="enrol-sent" className="text-sm font-bold">{c("c.att.enrolSent")}</p>
              <div className="flex gap-2 flex-wrap"><Btn data-testid="enrol-another" onClick={() => setStep(1)}>{x.another}</Btn><Btn secondary data-testid="enrol-see" onClick={() => go("people")}>{x.seeAll}</Btn></div>
            </div>
          )}
        </Panel>
        <Panel id="confirm" screen={screen}>
          <h2 className="text-xl font-bold">{c("c.att.requests")}</h2>
          {reqs && reqs.length === 0 && <p data-testid="att-none" className="text-sm">{c("c.att.none")}</p>}
          <ul className="space-y-2">
            {(reqs ?? []).map((r, i) => (
              <li key={r.personId} data-testid="att-request" className="border border-black p-3 space-y-2">
                <p className="font-bold break-words">{r.label.trim() || `${c("c.login.adult")} ${i + 1}`}</p>
                {r.village && <p className="text-sm break-words">{r.village}</p>}
                <Btn data-testid="att-confirm" onClick={() => void confirm(r.personId)}>{c("c.att.confirm")}</Btn>
              </li>
            ))}
          </ul>
          <Field id="att-manual" label={c("c.att.manual")}><TextInput id="att-manual" data-testid="att-manual" value={manual} maxLength={64} onChange={(e) => setManual(e.target.value.trim())} /></Field>
          <Btn secondary data-testid="att-manual-confirm" disabled={manual.length < 8} onClick={() => void confirm(manual)}>{c("c.att.confirm")}</Btn>
          {msg && <p role="status" data-testid="att-done" className="text-sm font-bold">{msg}</p>}
        </Panel>
        <Panel id="people" screen={screen}>
          <h2 className="text-xl font-bold">{c("c.att.mine")}</h2>
          <dl className="grid grid-cols-2 gap-2">
            {counts.map(([id, name, n]) => <div key={id} data-testid={`enrol-count-${id}`} className="border border-black p-2"><dt className="text-xs">{name}</dt><dd className="text-2xl font-bold">{n}</dd></div>)}
          </dl>
          {mine.length === 0 && <p data-testid="enrol-none" className="text-sm">{c("c.att.mineNone")}</p>}
          <ul className="space-y-2">
            {mine.map((e) => (
              <li key={e.id} data-testid="enrol-row" className="border border-black p-3 flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm break-words min-w-0">{e.label || ctxName(e.contextKind)} - {c(`c.att.st.${e.status}` as "c.att.st.pending")}</span>
                {e.status === "pending" && <Btn secondary data-testid="enrol-cancel" onClick={async () => { try { await civicIdentityApi.cancelEnrolment(e.id); setMsg(c("c.att.cancelled")); loadMine(); } catch (er) { fail(er); } }}>{c("c.att.cancel")}</Btn>}
              </li>
            ))}
          </ul>
        </Panel>
        <ErrorNote msg={err} />
      </div>

      <Panel id="report" screen={screen}>
        <IssueReport onSent={() => setTick((n) => n + 1)} />
        <AssistedSegment refreshKey={tick} />
        <AssistedEntry />
      </Panel>
      <Panel id="mine" screen={screen}>
        <MyReports refreshKey={tick} />
        <IssueFeed refreshKey={tick} />
      </Panel>
      <Panel id="household" screen={screen}><HouseholdPage token={token} /></Panel>
      <Panel id="account" screen={screen}>
        {me.flags?.includes("email_only") && <AddPhone onAdded={refreshMe} />}
        <ResidenceFlow declared={!!me.residence_declared} onDeclared={refreshMe} />
        <SessionsPage />
      </Panel>
      <Panel id="explore" screen={screen}><SurveysLink /><NotifyLink /><ConsultationsLink /><ScopeLink /></Panel>
      <Panel id="roles" screen={screen}><ConsolesHub /><OfficerApply /></Panel>
    </div>
  );
}
