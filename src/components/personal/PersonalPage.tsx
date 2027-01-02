/**
 * Personal documents behind a PIN (#/personal). The open key lives only in this component, so leaving the page locks it;
 * it also locks when the browser tab is hidden or after two idle minutes. Loaded on demand; nothing here talks to the server
 * beyond asking who is signed in.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { civicIdentityApi, tokenStore } from "../../api/civic";
import { useT } from "../../i18n";
import { Btn, Field, TextInput } from "../civic/ui";
import * as vault from "./vault";

const IDLE_MS = 120_000;
// TEMPORARY: the owner asked for this while checking the feature on the live server. Revert it when that is done.
// It is a fixed, public PIN, and it is never tried against a vault whose owner chose their own PIN.
const TEST_PIN = "483920";
const TEXT = {
  en: {
    title: "Personal", intro: "Your identity documents, locked with a PIN. They are encrypted before they are saved, stay in this browser only, and are never sent to us.",
    warn: "Use this only on your own device. Clearing the browser's data deletes the documents, so keep the originals.",
    // copy-lint-allow: "Voter ID card" is the official name of an identity document
    kinds: { aadhaar: "Aadhaar card", pan: "PAN card", passport: "Passport", driving_licence: "Driving licence", voter_id: "Voter ID card", ayushman: "Ayushman card" },
    signIn: "Sign in to use your documents vault.", goSignIn: "Go to sign in", unsupported: "This browser cannot encrypt files here, so the vault is not available.",
    createTitle: "Create your vault", newPin: "New 6-digit vault PIN", again: "Type the PIN again", create: "Create vault", weak: "Use 6 digits that are not all the same or in a row.", mismatch: "The two PINs do not match.",
    noRecovery: "Nobody can recover a forgotten PIN.", unlockTitle: "Vault locked", pin: "Vault PIN", unlock: "Unlock", working: "Working…",
    wrong: "Wrong PIN. Tries left before the vault is erased:", wait: "Too many wrong PINs. Try again in (seconds):", wiped: "The vault was erased after too many wrong PINs.",
    forgot: "Forgot PIN", forgotBody: "This deletes every document in this vault. They cannot be recovered.", erase: "Erase vault", cancel: "Cancel",
    lock: "Lock", added: "Saved", empty: "Not added", view: "View", close: "Close", add: "Add", replace: "Replace", remove: "Delete", removeBody: "Delete this document from this browser?",
    choose: "Choose a photo", front: "Add the front", back: "Add the back (optional)", save: "Save", failed: "That did not work. Please try again.", notImage: "Choose a photo or an image file.",
    skip: "Skip PIN (testing only)", skipNote: "For testing only. It does not protect anything, so use sample pictures, never a real document.",
  },
  te: {
    title: "వ్యక్తిగతం", intro: "మీ గుర్తింపు పత్రాలు పిన్‌తో లాక్ అవుతాయి. భద్రపరచే ముందే ఎన్‌క్రిప్ట్ అవుతాయి, ఈ బ్రౌజర్‌లోనే ఉంటాయి, మాకు ఎప్పటికీ పంపబడవు.",
    warn: "మీ సొంత పరికరంలోనే దీన్ని వాడండి. బ్రౌజర్ డేటా తుడిచేస్తే పత్రాలు పోతాయి, కాబట్టి అసలు పత్రాలు భద్రంగా ఉంచుకోండి.",
    kinds: { aadhaar: "ఆధార్ కార్డు", pan: "పాన్ కార్డు", passport: "పాస్‌పోర్ట్", driving_licence: "డ్రైవింగ్ లైసెన్స్", voter_id: "ఓటరు గుర్తింపు కార్డు", ayushman: "ఆయుష్మాన్ కార్డు" },
    signIn: "మీ పత్రాల వాల్ట్ వాడటానికి సైన్ ఇన్ చేయండి.", goSignIn: "సైన్ ఇన్‌కు వెళ్ళండి", unsupported: "ఈ బ్రౌజర్ ఇక్కడ ఫైళ్లను ఎన్‌క్రిప్ట్ చేయలేదు, కాబట్టి వాల్ట్ అందుబాటులో లేదు.",
    createTitle: "మీ వాల్ట్ సృష్టించండి", newPin: "కొత్త 6 అంకెల వాల్ట్ పిన్", again: "పిన్ మళ్ళీ టైప్ చేయండి", create: "వాల్ట్ సృష్టించు", weak: "అన్నీ ఒకటే కాని, వరుసగా లేని 6 అంకెలు వాడండి.", mismatch: "రెండు పిన్‌లు సరిపోలలేదు.",
    noRecovery: "మరచిపోయిన పిన్‌ను ఎవరూ తిరిగి ఇవ్వలేరు.", unlockTitle: "వాల్ట్ లాక్‌లో ఉంది", pin: "వాల్ట్ పిన్", unlock: "తెరువు", working: "పని జరుగుతోంది…",
    wrong: "తప్పు పిన్. వాల్ట్ తొలగించే ముందు మిగిలిన ప్రయత్నాలు:", wait: "చాలా సార్లు తప్పు పిన్. ఇన్ని సెకన్ల తర్వాత ప్రయత్నించండి:", wiped: "చాలా సార్లు తప్పు పిన్ ఇవ్వడంతో వాల్ట్ తొలగించబడింది.",
    forgot: "పిన్ మరచిపోయాను", forgotBody: "ఈ వాల్ట్‌లోని అన్ని పత్రాలు తొలగించబడతాయి. తిరిగి పొందలేరు.", erase: "వాల్ట్ తొలగించు", cancel: "రద్దు",
    lock: "లాక్", added: "భద్రంగా ఉంది", empty: "జోడించలేదు", view: "చూడు", close: "మూసివేయి", add: "జోడించు", replace: "మార్చు", remove: "తొలగించు", removeBody: "ఈ బ్రౌజర్ నుండి ఈ పత్రాన్ని తొలగించాలా?",
    choose: "ఫోటో ఎంచుకోండి", front: "ముందు వైపు జోడించండి", back: "వెనుక వైపు జోడించండి (ఐచ్ఛికం)", save: "భద్రపరచు", failed: "పని కాలేదు. మళ్ళీ ప్రయత్నించండి.", notImage: "ఫోటో లేదా చిత్రం ఫైల్ ఎంచుకోండి.",
    skip: "పిన్ దాటవేయి (పరీక్ష కోసమే)", skipNote: "పరీక్ష కోసం మాత్రమే. ఇది ఏ రక్షణా ఇవ్వదు, కాబట్టి నమూనా చిత్రాలే వాడండి, నిజమైన పత్రం వద్దు.",
  },
} as const;
type Words = (typeof TEXT)["en"] | (typeof TEXT)["te"];

/** Redraw the picture at a modest size. This also drops the camera's location and other hidden details. */
async function shrink(file: File): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * k));
  canvas.height = Math.max(1, Math.round(bmp.height * k));
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return canvas.toDataURL("image/jpeg", 0.82);
}

const Pin = ({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) => (
  <Field id={id} label={label}><TextInput id={id} data-testid={id} type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, ""))} /></Field>
);

export default function PersonalPage() {
  const { lang } = useT();
  const x: Words = TEXT[lang === "te" ? "te" : "en"];
  const [who, setWho] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => { const on = () => setTick((n) => n + 1); window.addEventListener("pp-session", on); return () => window.removeEventListener("pp-session", on); }, []);
  useEffect(() => {
    setWho(null);
    if (!tokenStore.get()) { setChecked(true); return; }
    setChecked(false);
    let live = true;
    civicIdentityApi.me().then((m) => { if (live) { setWho(m.id); setChecked(true); } }).catch(() => { if (live) setChecked(true); });
    return () => { live = false; };
  }, [tick]);

  return (
    <section data-testid="personal-page" className="max-w-2xl mx-auto space-y-4">
      <h1 className="text-2xl font-bold">{x.title}</h1>
      <p className="text-sm">{x.intro}</p>
      <p className="text-sm border border-black bg-[#FAF8F5] text-black p-3">{x.warn}</p>
      {!vault.supported() ? <p className="text-sm font-bold">{x.unsupported}</p>
        : who ? <div key={who}><Vault who={who} x={x} /></div>
        : checked ? <div className="space-y-2"><p data-testid="personal-signin" className="text-sm font-bold">{x.signIn}</p><Btn onClick={() => { window.location.hash = ""; window.dispatchEvent(new CustomEvent("pp-nav", { detail: "civic" })); }}>{x.goSignIn}</Btn></div>
        : <p role="status" className="text-sm">{x.working}</p>}
    </section>
  );
}

function Vault({ who, x }: { who: string; x: Words }) {
  const [stage, setStage] = useState<"loading" | "create" | "locked" | "open">("loading");
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [forgetting, setForgetting] = useState(false);
  const picking = useRef(false); // a phone's camera or file chooser hides the page; that must not lock the vault

  const [ownPin, setOwnPin] = useState(true);

  const lock = useCallback(async () => {
    setKey(null); setA(""); setB(""); setForgetting(false);
    setOwnPin(await vault.hasOwnPin(who));
    setStage((await vault.exists(who)) ? "locked" : "create");
  }, [who]);
  useEffect(() => { void lock().catch(() => setMsg(x.failed)); }, [lock, x]);
  useEffect(() => {
    if (stage !== "open") return;
    let timer = window.setTimeout(() => void lock(), IDLE_MS);
    const alive = () => { window.clearTimeout(timer); timer = window.setTimeout(() => void lock(), IDLE_MS); };
    const hidden = () => { if (document.visibilityState === "visible") { picking.current = false; alive(); } else if (!picking.current) void lock(); };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pointerdown", alive);
    window.addEventListener("keydown", alive);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pointerdown", alive); window.removeEventListener("keydown", alive); };
  }, [stage, lock]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setMsg("");
    try { await work(); } catch { setMsg(x.failed); }
    setBusy(false);
  };
  const create = () => {
    if (vault.weakPin(a)) return setMsg(x.weak);
    if (a !== b) return setMsg(x.mismatch);
    void run(async () => { setKey(await vault.create(who, a)); setA(""); setB(""); setStage("open"); });
  };
  const unlock = () => void run(async () => {
    const r = await vault.unlock(who, a);
    setA("");
    if ("key" in r) { setKey(r.key); setStage("open"); return; }
    if ("wiped" in r) { await lock(); setMsg(x.wiped); return; }
    setMsg("wait" in r ? `${x.wait} ${Math.ceil(r.wait / 1000)}` : `${x.wrong} ${r.wrong}`);
  });

  const skip = () => void run(async () => {
    if (await vault.hasOwnPin(who)) return;
    if (!(await vault.exists(who))) setKey(await vault.create(who, TEST_PIN, true));
    else {
      const r = await vault.unlock(who, TEST_PIN);
      if (!("key" in r)) return setMsg(x.failed);
      setKey(r.key);
    }
    setStage("open");
  });

  return (
    <div className="space-y-4">
      {(stage === "create" || (stage === "locked" && !ownPin)) && (
        <div className="space-y-1">
          <Btn secondary data-testid="personal-skip-pin" disabled={busy} onClick={skip}>{x.skip}</Btn>
          <p className="text-sm">{x.skipNote}</p>
        </div>
      )}
      {msg && <p role="alert" data-testid="personal-message" className="text-sm font-bold">{msg}</p>}
      {busy && <p role="status" className="text-sm">{x.working}</p>}
      {stage === "create" && (
        <form className="space-y-3 border border-black p-3" onSubmit={(e) => { e.preventDefault(); create(); }}>
          <h2 className="font-bold">{x.createTitle}</h2>
          <Pin id="personal-pin" label={x.newPin} value={a} onChange={setA} />
          <Pin id="personal-pin-again" label={x.again} value={b} onChange={setB} />
          <p className="text-sm">{x.noRecovery}</p>
          <Btn type="submit" data-testid="personal-create" disabled={busy}>{x.create}</Btn>
        </form>
      )}
      {stage === "locked" && (
        <div className="space-y-3 border border-black p-3">
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); unlock(); }}>
            <h2 className="font-bold">{x.unlockTitle}</h2>
            <Pin id="personal-pin" label={x.pin} value={a} onChange={setA} />
            <Btn type="submit" data-testid="personal-unlock" disabled={busy || a.length !== 6}>{x.unlock}</Btn>
          </form>
          {forgetting ? (
            <div className="space-y-2">
              <p className="text-sm font-bold">{x.forgotBody}</p>
              <div className="flex gap-2"><Btn data-testid="personal-erase" onClick={() => void run(async () => { await vault.wipe(who); await lock(); })}>{x.erase}</Btn><Btn secondary onClick={() => setForgetting(false)}>{x.cancel}</Btn></div>
            </div>
          ) : <Btn secondary data-testid="personal-forgot" onClick={() => setForgetting(true)}>{x.forgot}</Btn>}
        </div>
      )}
      {stage === "open" && key && (
        <>
          <Documents who={who} vaultKey={key} x={x} run={run} busy={busy} setMsg={setMsg} picking={picking} />
          <Btn secondary data-testid="personal-lock" onClick={() => void lock()}>{x.lock}</Btn>
        </>
      )}
    </div>
  );
}

function Documents({ who, vaultKey, x, run, busy, setMsg, picking }: { who: string; vaultKey: CryptoKey; x: Words; run: (w: () => Promise<void>) => Promise<void>; busy: boolean; setMsg: (m: string) => void; picking: { current: boolean } }) {
  const [saved, setSaved] = useState<vault.Kind[]>([]);
  const [open, setOpen] = useState<{ kind: vault.Kind; mode: "add" | "view" | "remove"; pages: string[] } | null>(null);
  const refresh = useCallback(async () => setSaved(await vault.stored(who)), [who]);
  useEffect(() => { void refresh(); }, [refresh]);

  const pick = async (file: File | undefined) => {
    picking.current = false;
    if (!file) return;
    try {
      const page = await shrink(file);
      setMsg("");
      setOpen((o) => (o?.mode === "add" ? { ...o, pages: [...o.pages, page] } : o));
    } catch { setMsg(x.notImage); }
  };

  return (
    <ul className="space-y-3">
      {vault.KINDS.map((kind) => {
        const has = saved.includes(kind);
        const mine = open?.kind === kind ? open : null;
        const name = x.kinds[kind];
        const pages = mine && mine.mode !== "remove" && mine.pages.map((src, i) => <img key={i} data-testid={`personal-page-${kind}`} src={src} alt={`${name} ${i + 1}`} className="max-w-full max-h-72 border border-black" />);
        return (
          <li key={kind} data-testid={`personal-doc-${kind}`} className="border border-black p-3 space-y-2">
            <div className="flex justify-between gap-2"><h2 className="font-bold">{name}</h2><span data-testid={`personal-status-${kind}`} className="text-sm">{has ? x.added : x.empty}</span></div>
            {pages}
            {mine?.mode === "add" ? (
              <div className="space-y-2">
                {mine.pages.length < vault.MAX_PAGES && (
                  <label className="block text-sm font-bold">{mine.pages.length ? x.back : x.front}
                    <input data-testid={`personal-file-${kind}`} type="file" accept="image/*" aria-label={`${x.choose}: ${name}`} className="block w-full min-h-[44px] text-sm"
                      onClick={() => { picking.current = true; }} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
                  </label>
                )}
                <div className="flex gap-2">
                  <Btn data-testid={`personal-save-${kind}`} disabled={busy || !mine.pages.length} onClick={() => void run(async () => { await vault.put(who, vaultKey, kind, mine.pages); await refresh(); setOpen(null); })}>{x.save}</Btn>
                  <Btn secondary onClick={() => setOpen(null)}>{x.cancel}</Btn>
                </div>
              </div>
            ) : mine?.mode === "remove" ? (
              <div className="space-y-2">
                <p className="text-sm font-bold">{x.removeBody}</p>
                <div className="flex gap-2"><Btn data-testid={`personal-confirm-remove-${kind}`} onClick={() => void run(async () => { await vault.remove(who, kind); await refresh(); setOpen(null); })}>{x.remove}</Btn><Btn secondary onClick={() => setOpen(null)}>{x.cancel}</Btn></div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {has && <Btn data-testid={`personal-view-${kind}`} aria-label={`${mine ? x.close : x.view}: ${name}`} onClick={() => void run(async () => setOpen(mine ? null : { kind, mode: "view", pages: await vault.get(who, vaultKey, kind) }))}>{mine ? x.close : x.view}</Btn>}
                <Btn secondary data-testid={`personal-add-${kind}`} aria-label={`${has ? x.replace : x.add}: ${name}`} onClick={() => setOpen({ kind, mode: "add", pages: [] })}>{has ? x.replace : x.add}</Btn>
                {has && <Btn secondary data-testid={`personal-remove-${kind}`} aria-label={`${x.remove}: ${name}`} onClick={() => setOpen({ kind, mode: "remove", pages: [] })}>{x.remove}</Btn>}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
