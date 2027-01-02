/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { lazy, Suspense, useEffect, useState } from "react";
import { Activity } from "lucide-react";

import Navbar from "./components/Navbar";
import FAQPage from "./components/FAQPage";
import ElectionsPage from "./components/ElectionsPage";
import MediaPage from "./components/media/MediaPage";
import { parseMediaHash } from "./components/media/playerLogic";
import PollGate from "./components/civic/PollGate";
import PollsAdmin from "./components/civic/consoles/PollsAdmin";
import RegistrationsAdmin from "./components/civic/consoles/RegistrationsAdmin";
import VideosAdmin from "./components/civic/consoles/VideosAdmin";
import EciConsole from "./components/civic/consoles/EciConsole";
import { ProfilePhotoSection } from "./components/civic/ProfilePhotoPicker";
import { signupExtras } from "./components/civic/SignupTypes";
import CivicTab from "./components/volunteer/CivicTab";
import SurveyResponsesAdmin from "./components/civic/consoles/SurveyResponsesAdmin";
import MediaAdmin from "./components/civic/consoles/MediaAdmin";
import ConstituencySearch from "./components/ConstituencySearch";
import HomePage from "./components/pages/HomePage";
import AnalyticsPage from "./components/pages/AnalyticsPage";
import MapPage from "./components/maps/MapPage";
import SurveyPage from "./components/pages/SurveyPage";
import MethodologyPage from "./components/pages/MethodologyPage";
import AdminPage from "./components/pages/AdminPage";
import { PrivacyPage, TermsPage, WhoSeesPage } from "./components/pages/LegalPages";
import { StateProvider, useStateCtx, useElectionYears } from "./state/StateContext";
import { LangProvider, useT } from "./i18n";
import ProfilePage from "./components/profiles/ProfilePage";
import CountDayPage, { isCountDayHash } from "./components/pages/CountDayPage";
import NotifyRoot, { isNotifyHash } from "./components/notify/NotifyRoot";
import DegradedBanner from "./components/DegradedBanner";
import ScopeDashboard, { isDashboardHash } from "./components/scope/ScopeDashboard";
import PlaceSearch from "./components/profiles/PlaceSearch";
import { parseProfileHash } from "./api/profiles";
import { tokenStore } from "./api/civic";
import { isSurveysHash } from "./components/surveys/SurveysRoot";
import PeoplePage, { isPeopleHash } from "./components/people/PeoplePage";
import { PEOPLE_TEXT } from "./components/people/peopleText";
import AnalyticsRoot, { AnalyticsLinks, isAnalyticsHash } from "./components/analytics/AnalyticsRoot";

import { THEMES, themeBase, themeClasses, type Theme } from "./lib/themes";
const PersonalPage = lazy(() => import("./components/personal/PersonalPage")); // loaded only when opened
const TABS = ["home", "map", "analytics", "elections", "civic", "media", "constituencies", "survey", "methodology", "faq", "admin", "privacy", "terms", "who", "people"];

/** A phone-sized screen with nobody signed in opens on the sign-in screen (the civic tab); `?home=1` opens the home page instead. Other screens stay one tap away. */
export function startsOnSignIn(): boolean {
  try {
    if (new URLSearchParams(window.location.search).get("home")) return false;
    return !tokenStore.get() && window.matchMedia("(max-width: 767px)").matches;
  } catch { return false; }
}

function initialTab(): string {
  try { if (window.location.pathname.replace(/\/+$/, "") === "/admin") return "admin"; } catch { /* ignore */ }
  try { if (/^#\/map(\/|$)/.test(window.location.hash)) return "map"; } catch { /* ignore */ }
  try { if (isAnalyticsHash(window.location.hash)) return "analytics"; } catch { /* ignore */ }
  try { if (parseProfileHash(window.location.hash)) return "constituencies"; } catch { /* ignore */ }
  try { if (isPeopleHash(window.location.hash)) return "people"; } catch { /* ignore */ }
  try { if (isSurveysHash(window.location.hash)) return "survey"; } catch { /* ignore */ }
  try { if (parseMediaHash(window.location.hash)) return "media"; } catch { /* ignore */ }
  try { const q = new URLSearchParams(window.location.search); if (q.get("invite") || q.get("activate")) return "civic"; } catch { /* ignore */ }
  if (startsOnSignIn()) return "civic";
  return "home";
}

function AppInner() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem("app-theme");
      if (THEMES.includes(saved as Theme)) return saved as Theme;
    } catch { /* ignore */ }
    return "beige";
  });
  useEffect(() => { try { localStorage.setItem("app-theme", theme); } catch { /* ignore */ } }, [theme]);

  const [currentTab, setCurrentTabRaw] = useState<string>(initialTab);
  // Profile pages (#/constituency/<ST>/<n>, #/place/<ST>/<level>/<code>) take over the main area until a tab is chosen or Back is pressed.
  // Count-day page (#/countday, S-41): plain read-only page that takes over the main area while the hash is set.
  // Government notifications (#/notifications...): takes over the main area while the hash is set.
  // Broadcast poll admin screen (#/polls-admin, S-185). It is its own route so the lite civic bundle does not carry it.
  const [pollsRoute, setPollsRoute] = useState(() => { try { return window.location.hash === "#/polls-admin"; } catch { return false; } });
  useEffect(() => { const on = () => setPollsRoute(window.location.hash === "#/polls-admin"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const [regRoute, setRegRoute] = useState(() => { try { return window.location.hash === "#/registrations-admin"; } catch { return false; } });
  useEffect(() => { const on = () => setRegRoute(window.location.hash === "#/registrations-admin"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const [personalRoute, setPersonalRoute] = useState(() => { try { return window.location.hash === "#/personal"; } catch { return false; } });
  useEffect(() => { const on = () => setPersonalRoute(window.location.hash === "#/personal"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const [videosRoute, setVideosRoute] = useState(() => { try { return window.location.hash === "#/videos-admin"; } catch { return false; } });
  useEffect(() => { const on = () => setVideosRoute(window.location.hash === "#/videos-admin"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const [mediaAdminRoute, setMediaAdminRoute] = useState(() => { try { return window.location.hash === "#/media-admin"; } catch { return false; } });
  // Election commission officer board (#/eci-officer). Its own route, like the other admin screens, so the lite civic bundle does not carry it.
  const [eciRoute, setEciRoute] = useState(() => { try { return window.location.hash === "#/eci-officer"; } catch { return false; } });
  useEffect(() => { const on = () => setEciRoute(window.location.hash === "#/eci-officer"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  // Admin-only survey response counts (#/survey-responses): counts only, its own route for the same bundle-budget reason.
  const [surveyRespRoute, setSurveyRespRoute] = useState(() => { try { return window.location.hash === "#/survey-responses"; } catch { return false; } });
  useEffect(() => { const on = () => setSurveyRespRoute(window.location.hash === "#/survey-responses"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  useEffect(() => { const on = () => setMediaAdminRoute(window.location.hash === "#/media-admin"); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const [notifyRoute, setNotifyRoute] = useState(() => { try { return isNotifyHash(window.location.hash); } catch { return false; } });
  useEffect(() => {
    const on = () => setNotifyRoute(isNotifyHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const [cdRoute, setCdRoute] = useState(() => { try { return isCountDayHash(window.location.hash); } catch { return false; } });
  useEffect(() => {
    const on = () => setCdRoute(isCountDayHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // Scoped dashboards (#/dashboard, S-40): read-only hub for signed-in role holders; the server decides what each panel shows.
  const [dashRoute, setDashRoute] = useState(() => { try { return isDashboardHash(window.location.hash); } catch { return false; } });
  useEffect(() => {
    const on = () => setDashRoute(isDashboardHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const [profileRoute, setProfileRoute] = useState(() => { try { return parseProfileHash(window.location.hash); } catch { return null; } });
  useEffect(() => {
    const on = () => setProfileRoute(parseProfileHash(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const closeProfile = () => {
    if (parseProfileHash(window.location.hash)) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setProfileRoute(null);
  };
  // People pages (#/people/...) live in the "people" tab; choosing another tab clears that hash.
  useEffect(() => {
    const on = () => { if (isPeopleHash(window.location.hash)) setCurrentTabRaw("people"); else if (isSurveysHash(window.location.hash)) { closeProfile(); setCurrentTabRaw("survey"); } };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // Media addresses (#/media, #/media/watch|live|ours, S-296) open the Media tab; the page itself picks the section.
  useEffect(() => {
    const on = () => { if (parseMediaHash(window.location.hash)) { closeProfile(); setCurrentTabRaw("media"); } };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // Turnout / comparison / history pages (#/analytics/turnout|compare|history) replace the analytics overview while the hash is set.
  const [anRoute, setAnRoute] = useState(() => { try { return isAnalyticsHash(window.location.hash); } catch { return false; } });
  useEffect(() => {
    const on = () => { const is = isAnalyticsHash(window.location.hash); setAnRoute(is); if (is) { closeProfile(); setCurrentTabRaw("analytics"); } };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const setCurrentTab = (tab: string) => {
    if (isAnalyticsHash(window.location.hash)) { window.history.replaceState(null, "", window.location.pathname + window.location.search); setAnRoute(false); }
    closeProfile();
    if (window.location.hash === "#/registrations-admin") { window.history.replaceState(null, "", window.location.pathname + window.location.search); setRegRoute(false); }
    if (window.location.hash === "#/personal") { window.history.replaceState(null, "", window.location.pathname + window.location.search); setPersonalRoute(false); }
    if (isDashboardHash(window.location.hash)) { window.history.replaceState(null, "", window.location.pathname + window.location.search); setDashRoute(false); }
    if (isNotifyHash(window.location.hash)) { window.history.replaceState(null, "", window.location.pathname + window.location.search); setNotifyRoute(false); }
    if (isCountDayHash(window.location.hash)) { window.history.replaceState(null, "", window.location.pathname + window.location.search); setCdRoute(false); }
    if (tab !== "people" && isPeopleHash(window.location.hash)) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (tab !== "survey" && isSurveysHash(window.location.hash)) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (tab !== "media" && parseMediaHash(window.location.hash)) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setCurrentTabRaw(tab);
  };
  const { state: stateCode, config: stateCfg } = useStateCtx();
  const latestAssemblyYear = useElectionYears(stateCode, "assembly")[0];
  const { t, lang } = useT();

  useEffect(() => {
    const on = (e: Event) => {
      const tab = String((e as CustomEvent).detail);
      setCurrentTab(TABS.includes(tab) ? tab : "home");
    };
    window.addEventListener("pp-nav", on);
    return () => window.removeEventListener("pp-nav", on);
  }, []);

  const stateName = lang === "te" ? stateCfg.nameTe : stateCfg.name;
  const bg = themeBase(theme);

  return (
    <div className={`min-h-screen flex flex-col justify-between font-sans selection:bg-black selection:text-[#F9F7F2] transition-colors duration-300 ${themeClasses(theme)} ${bg}`}>
      <DegradedBanner />
      <Navbar currentTab={regRoute ? "registrations" : personalRoute ? "personal" : currentTab} setCurrentTab={setCurrentTab} theme={theme} setTheme={setTheme} />

      <main className={`flex-grow max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 ${currentTab === "media" ? "py-3 sm:py-10" : "py-10"}`}>
        {personalRoute ? <Suspense fallback={null}><PersonalPage /></Suspense> : regRoute ? <RegistrationsAdmin /> : pollsRoute ? <PollsAdmin /> : videosRoute ? <VideosAdmin /> : mediaAdminRoute ? <MediaAdmin /> : eciRoute ? <EciConsole /> : surveyRespRoute ? <SurveyResponsesAdmin /> : notifyRoute ? <NotifyRoot /> : dashRoute ? <ScopeDashboard /> : cdRoute ? <CountDayPage /> : profileRoute ? (
          <ProfilePage route={profileRoute} onBack={() => { if (window.history.length > 1) window.history.back(); else closeProfile(); }} />
        ) : (<>
        {currentTab === "home" && <HomePage theme={theme} />}
        {currentTab === "map" && <MapPage theme={theme} />}
        {currentTab === "analytics" && (anRoute ? <AnalyticsRoot /> : <><AnalyticsLinks /><AnalyticsPage /></>)}
        {currentTab === "elections" && <ElectionsPage />}
        {currentTab === "civic" && <CivicTab signupExtras={signupExtras} photoSection={<ProfilePhotoSection />} adminHome={(openAll) => (<>
          <p><a data-testid="registrations-admin-link-home" href="#/registrations-admin" className="underline font-bold">Registrations by place (map and statistics)</a></p>
          <h1 className="text-2xl font-bold">Publish a survey</h1>
          <PollsAdmin />
          <p><a data-testid="videos-admin-link-home" href="#/videos-admin" className="underline font-bold">Send a video to all members</a></p>
          <p><a data-testid="survey-responses-link-home" href="#/survey-responses" className="underline font-bold">Survey responses (counts by survey)</a></p>
          <p><a data-testid="eci-admin-link-home" href="#/eci-officer" className="underline font-bold">Election commission officer board</a></p>
          <p><a data-testid="media-admin-link-home" href="#/media-admin" className="underline font-bold">Media sources, reports and silence windows</a></p>
          <button type="button" data-testid="admin-more" onClick={openAll} className="min-h-[44px] min-w-[44px] px-4 py-2 text-sm font-bold border border-black bg-white text-black">Other tools (all sections)</button>
        </>)} />}
        {currentTab === "media" && <MediaPage />}
        {currentTab === "constituencies" && <><ConstituencySearch year={latestAssemblyYear} type="assembly" /><PlaceSearch /></>}
        {currentTab === "survey" && <SurveyPage />}
        {currentTab === "methodology" && <MethodologyPage />}
        {currentTab === "faq" && <FAQPage />}
        {currentTab === "admin" && <AdminPage />}
        {currentTab === "privacy" && <PrivacyPage />}
        {currentTab === "terms" && <TermsPage />}
        {currentTab === "who" && <WhoSeesPage />}
        {currentTab === "people" && <PeoplePage />}
        </>)}
      </main>

      <footer className="bg-[#FAF8F5] text-[#121212] border-t border-black grid grid-cols-1 md:grid-cols-12 gap-8 px-8 sm:px-12 py-10 text-xs font-serif">
        <div className="md:col-span-7 space-y-3">
          <div className="flex items-center space-x-2">
            <div className="border border-black bg-black text-[#FAF8F5] p-2 flex items-center justify-center"><Activity className="w-4 h-4" /></div>
            <strong className="font-sans text-xs tracking-[0.25em] uppercase font-black">PEOPLE PULSE {stateName}</strong>
          </div>
          <p className="leading-relaxed text-[11px] max-w-md">{t("footer.about")}</p>
        </div>
        <div className="md:col-span-5 space-y-2 font-sans text-[10px]">
          <strong className="block uppercase tracking-[0.2em] font-black pb-2 border-b border-black/10">{t("footer.links")}</strong>
          {(["elections", "constituencies", "methodology", "civic", "privacy", "terms", "who", "people"] as const).map((tab) => (
            <button key={tab} data-testid={`footer-link-${tab}`} type="button" onClick={() => { setCurrentTab(tab); window.scrollTo?.(0, 0); }} className="block hover:underline text-left cursor-pointer py-1 min-h-[24px]">
              {tab === "people" ? PEOPLE_TEXT[lang]["ppl.tab"] : tab === "constituencies" ? t("nav.constituencies") : tab === "elections" ? t("nav.elections") : tab === "civic" ? t("nav.civic") : tab === "privacy" ? t("nav.privacy") : tab === "terms" ? t("nav.terms") : tab === "who" ? t("nav.who") : t("nav.methodology")}
            </button>
          ))}
        </div>
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <LangProvider>
      <StateProvider>
        <PollGate><AppInner /></PollGate>
      </StateProvider>
    </LangProvider>
  );
}
