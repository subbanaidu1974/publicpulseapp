import { useState, type ReactNode } from "react";
import { Landmark, Newspaper, User } from "lucide-react";
import { useT } from "../../i18n";
import { Btn } from "./ui";
import ProfilePhotoPicker from "./ProfilePhotoPicker";
import type { SignupExtras, SignupType } from "./SignUpFlow";

// The Telugu is machine-drafted and has not been read by a Telugu speaker.
const EN: Record<string, string> = {
  choose: "Who are you signing up as?", chooseHelp: "Pick the one that fits. Every account starts as an ordinary resident account. Choosing media or party here does not switch on any extra access.",
  change: "Change", next: "What happens next", cont: "Continue",
  "citizen.t": "Resident", "citizen.d": "Report local problems, back reports from neighbours and answer opinion surveys.",
  "media.t": "Media or journalist", "media.d": "For reporters and news organisations who want the read-only media tools.",
  "party.t": "Party or politician", "party.d": "For political parties and elected representatives.",
  "citizen.h": "Sign up as a resident", "media.h": "Sign up as media or journalist", "party.h": "Sign up as a party or politician",
  "media.n1": "Your account is created now as a resident account, with the same privacy rules as everyone.",
  "media.n2": "Media tools (issue summaries, exports and published survey figures for your state) are switched on only by an administrator who checks who you are. A second administrator must approve it.",
  "media.n3": "Nothing you chose here grants access by itself. Ask the platform administrator and say your organisation and state. There is no request form in the app yet.",
  "party.n1": "Your account is created now as a resident account, with the same privacy rules as everyone.",
  "party.n2": "Access for a party or an elected representative is tied to a constituency and is switched on only by an administrator who checks who you are. A second administrator must approve it.",
  "party.n3": "Nothing you chose here grants access by itself. Ask the platform administrator and say your role and constituency. There is no request form in the app yet. No party membership is collected at sign-up.",
};
const TE: Record<string, string> = {
  choose: "మీరు ఎవరిగా నమోదు అవుతున్నారు?", chooseHelp: "సరిపోయేదాన్ని ఎంచుకోండి. ప్రతి ఖాతా సాధారణ నివాసి ఖాతాగానే మొదలవుతుంది. ఇక్కడ మీడియా లేదా పార్టీ ఎంచుకున్నంత మాత్రాన అదనపు అనుమతులు రావు.",
  change: "మార్చండి", next: "తరువాత ఏమి జరుగుతుంది", cont: "కొనసాగించండి",
  "citizen.t": "నివాసి", "citizen.d": "స్థానిక సమస్యలను తెలియజేయండి, పొరుగువారి నివేదికలకు మద్దతు ఇవ్వండి, అభిప్రాయ సర్వేలకు సమాధానం ఇవ్వండి.",
  "media.t": "మీడియా లేదా జర్నలిస్టు", "media.d": "చదవడానికి మాత్రమే ఉన్న మీడియా సాధనాలు కావాల్సిన విలేకరులు, వార్తా సంస్థల కోసం.",
  "party.t": "పార్టీ లేదా రాజకీయ నాయకుడు", "party.d": "రాజకీయ పార్టీలు మరియు ఎన్నికైన ప్రతినిధుల కోసం.",
  "citizen.h": "నివాసిగా నమోదు", "media.h": "మీడియా లేదా జర్నలిస్టుగా నమోదు", "party.h": "పార్టీ లేదా రాజకీయ నాయకుడిగా నమోదు",
  "media.n1": "మీ ఖాతా ఇప్పుడు నివాసి ఖాతాగా సృష్టించబడింది, అందరికీ ఉన్న గోప్యతా నియమాలే వర్తిస్తాయి.",
  "media.n2": "మీడియా సాధనాలు (సమస్యల సారాంశాలు, ఎగుమతులు, మీ రాష్ట్రానికి ప్రచురించిన సర్వే గణాంకాలు) మీరు ఎవరో పరిశీలించిన నిర్వాహకుడు మాత్రమే ఆన్ చేస్తారు. రెండవ నిర్వాహకుడు ఆమోదించాలి.",
  "media.n3": "ఇక్కడ మీరు ఎంచుకున్నది ఒక్కటే అనుమతి ఇవ్వదు. ప్లాట్‌ఫారమ్ నిర్వాహకుడిని అడగండి, మీ సంస్థ మరియు రాష్ట్రం చెప్పండి. యాప్‌లో ఇంకా అభ్యర్థన ఫారం లేదు.",
  "party.n1": "మీ ఖాతా ఇప్పుడు నివాసి ఖాతాగా సృష్టించబడింది, అందరికీ ఉన్న గోప్యతా నియమాలే వర్తిస్తాయి.",
  "party.n2": "పార్టీ లేదా ఎన్నికైన ప్రతినిధి అనుమతి ఒక నియోజకవర్గానికి ముడిపడి ఉంటుంది, మీరు ఎవరో పరిశీలించిన నిర్వాహకుడు మాత్రమే ఆన్ చేస్తారు. రెండవ నిర్వాహకుడు ఆమోదించాలి.",
  "party.n3": "ఇక్కడ మీరు ఎంచుకున్నది ఒక్కటే అనుమతి ఇవ్వదు. ప్లాట్‌ఫారమ్ నిర్వాహకుడిని అడగండి, మీ పాత్ర మరియు నియోజకవర్గం చెప్పండి. యాప్‌లో ఇంకా అభ్యర్థన ఫారం లేదు. నమోదు సమయంలో పార్టీ సభ్యత్వం సేకరించబడదు.",
};
const TYPES: { id: SignupType; icon: typeof User; color: string }[] = [
  { id: "citizen", icon: User, color: "#0E7490" },
  { id: "media", icon: Newspaper, color: "#C2255C" },
  { id: "party", icon: Landmark, color: "#E8590C" },
];
const useS = () => { const { lang } = useT(); return (k: string) => (lang === "te" ? TE[k] : EN[k]) ?? k; };

/** First step: who is signing up. Three large cards; the choice shapes the pages that follow and nothing else (no role is granted from here). */
function Chooser({ pick }: { pick: (t: SignupType) => void }) {
  const s = useS();
  return (
    <section data-testid="su-type-chooser" aria-labelledby="su-type-h" className="space-y-3">
      <h3 id="su-type-h" className="text-lg font-bold">{s("choose")}</h3>
      <p className="text-sm">{s("chooseHelp")}</p>
      <div className="grid gap-3">
        {TYPES.map(({ id, icon: Icon, color }) => (
          <button key={id} type="button" data-testid={`su-type-${id}`} onClick={() => pick(id)}
            className="text-left border border-black bg-white text-black p-4 min-h-[72px] flex items-stretch gap-3 cursor-pointer">
            <span aria-hidden="true" className="w-2 shrink-0 rounded" style={{ background: color }} />
            <span aria-hidden="true" className="shrink-0 self-center" style={{ color }}><Icon className="w-7 h-7" /></span>
            <span className="min-w-0">
              <span className="block font-bold text-base">{s(`${id}.t`)}</span>
              <span className="block text-sm">{s(`${id}.d`)}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** The banner above every sign-up step once a type is chosen: its own title, accent and a way to change the choice. */
function Header({ type, change }: { type: SignupType; change: () => void }) {
  const s = useS();
  const t = TYPES.find((x) => x.id === type)!;
  const Icon = t.icon;
  return (
    <div data-testid={`su-type-header-${type}`} className="border border-black bg-white text-black p-3 flex items-center gap-3">
      <span aria-hidden="true" className="w-2 self-stretch rounded shrink-0" style={{ background: t.color }} />
      <span aria-hidden="true" style={{ color: t.color }}><Icon className="w-6 h-6" /></span>
      <span className="min-w-0 flex-1 font-bold">{s(`${type}.h`)}</span>
      <button type="button" data-testid="su-type-change" onClick={change} className="min-h-[44px] px-3 text-sm font-bold underline">{s("change")}</button>
    </div>
  );
}

/** After the account exists: the optional photo, then (media and party only) a page that says plainly what happens next. */
function After({ type, done }: { type: SignupType; done: () => void }) {
  const s = useS();
  const [phase, setPhase] = useState<"photo" | "next">("photo");
  if (phase === "photo") return <ProfilePhotoPicker mode="signup" onDone={() => (type === "citizen" ? done() : setPhase("next"))} />;
  return (
    <section data-testid={`su-next-${type}`} aria-labelledby="su-next-h" className="space-y-3">
      <h3 id="su-next-h" className="text-lg font-bold">{s("next")}</h3>
      <ol className="list-decimal pl-5 space-y-2 text-sm">
        {[1, 2, 3].map((n) => <li key={n}>{s(`${type}.n${n}`)}</li>)}
      </ol>
      <Btn data-testid="su-next-continue" onClick={done}>{s("cont")}</Btn>
    </section>
  );
}

/** Handed to SignUpFlow by the main app only; the lite build keeps the plain sign-up with no type step. */
export const signupExtras: SignupExtras = {
  chooser: (pick): ReactNode => <Chooser pick={pick} />,
  header: (type, change): ReactNode => <Header type={type} change={change} />,
  after: (type, done): ReactNode => <After type={type} done={done} />,
};
