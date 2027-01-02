/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from "react";
import { Activity, Menu, X, Moon, MoonStar, Sun, Sunrise, Sparkles, Compass, Waves } from "lucide-react";
import { NEXT_THEME, THEME_LABEL, type Theme } from "../lib/themes";
import { useStateCtx } from "../state/StateContext";
import { isStateCode, STATES } from "../lib/states";
import { useT } from "../i18n";
import { civicIdentityApi, tokenStore } from "../api/civic";
import { profilePhotoApi } from "../api/profilePhoto";
import { useVideos } from "./media/useVideos";
import { mediaText } from "./media/mediaText";


interface NavbarProps {
  currentTab: string;
  setCurrentTab: (tab: string) => void;
  theme: Theme;
  setTheme: (theme: Theme) => void;
}

const THEME_ICON = { beige: Moon, dark: Sparkles, "dark-beige": Sun, "earth-yellow": Compass, sunrise: Sunrise, ocean: Waves, midnight: MoonStar } as const;

/** The signed-in person's chosen label as an initial in a circle, with the name beside it on wide screens. Text, so the name is read out and survives every theme. */
function UserChip({ name, photo = null, showName = false }: { name: string | null; photo?: string | null; showName?: boolean }) {
  const initial = Array.from(name ?? "")[0]?.toUpperCase() ?? "";
  return (
    <span data-testid="nav-user" title={name ?? undefined} className="flex items-center gap-2 min-w-0">
      {photo
        ? <img data-testid="nav-user-photo" src={photo} alt="" aria-hidden="true" className="w-8 h-8 shrink-0 rounded-full border border-black object-cover" />
        : <span aria-hidden="true" className="w-8 h-8 shrink-0 rounded-full border border-black bg-transparent flex items-center justify-center text-xs font-black">{initial}</span>}
      {name && (showName ? <span data-testid="nav-user-name" className="max-w-[10rem] truncate text-xs font-bold">{name}</span> : <span className="sr-only">{name}</span>)}
    </span>
  );
}

export default function Navbar({ currentTab, setCurrentTab, theme, setTheme }: NavbarProps) {
  const [isOpenInput, setIsOpenInput] = useState(false);
  const { state, config, setState } = useStateCtx();
  const { t, lang, setLang } = useT();
  const [isDesktop, setIsDesktop] = useState<boolean>(() => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const on = () => setIsDesktop(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  const [signedIn, setSignedIn] = useState<boolean>(() => !!tokenStore.get());
  const [sessionTick, setSessionTick] = useState(0); // a different account can replace the current one without signing out
  useEffect(() => {
    const on = () => { setSignedIn(!!tokenStore.get()); setSessionTick((n) => n + 1); };
    window.addEventListener("pp-session", on);
    return () => window.removeEventListener("pp-session", on);
  }, []);
  // The display label the person chose at sign-up (optional; GET /identity/me). There is no profile photo in the identity record, so the badge shows an initial. Nothing shows when no label is set.
  const [who, setWho] = useState<string | null>(null);
  // Only decides which tabs are drawn; the server checks the admin role on every admin request.
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (!signedIn) { setWho(null); setIsAdmin(false); return; }
    let live = true;
    civicIdentityApi.me().then((m) => { if (live) { setWho(m.label?.trim() || null); setIsAdmin(!!m.roles?.includes("admin")); } }).catch(() => { if (live) { setWho(null); setIsAdmin(false); } });
    return () => { live = false; };
  }, [signedIn, sessionTick]);
  // The optional profile photo (owner only). Reloaded when it is added, changed or removed (the picker announces "pp-profile").
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoTick, setPhotoTick] = useState(0);
  useEffect(() => { const on = () => setPhotoTick((n) => n + 1); window.addEventListener("pp-profile", on); return () => window.removeEventListener("pp-profile", on); }, []);
  useEffect(() => {
    if (!signedIn) { setPhoto(null); return; }
    let live = true, url: string | null = null;
    profilePhotoApi.url().then((u) => { url = u; if (live) setPhoto(u); else if (u) URL.revokeObjectURL(u); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [signedIn, photoTick]);
  const vids = useVideos();
  const newVideos = signedIn ? vids.unseen.length : 0;
  const logout = async () => { await civicIdentityApi.logout(); tokenStore.clear(); setIsOpenInput(false); };

  const navItems = [
    { id: "home", label: t("nav.home") },
    { id: "map", label: t("nav.map") },
    { id: "analytics", label: t("nav.analytics") },
    { id: "elections", label: t("nav.elections") },
    { id: "civic", label: t("nav.civic") },
    { id: "media", label: t("nav.media") + (newVideos ? ` (${newVideos})` : ""), aria: newVideos ? `${t("nav.media")}, ${newVideos} ${mediaText(lang, "m.badge")}` : undefined },
    { id: "constituencies", label: `${t("nav.constituencies")} (${config.assemblySeats})` },
    { id: "survey", label: t("nav.survey") },
    { id: "methodology", label: t("nav.methodology") },
    { id: "faq", label: t("nav.faq") },
    ...(signedIn ? [{ id: "personal", label: lang === "te" ? "వ్యక్తిగతం" : "Personal" }] : []),
    ...(isAdmin ? [{ id: "registrations", label: lang === "te" ? "నమోదుల ట్రాకర్" : "Registrations Tracker" }] : []),
  ];

  const handleNavClick = (tabId: string) => {
    if (tabId === "registrations") window.location.hash = "#/registrations-admin"; // its own page, not one of the tabs
    else if (tabId === "personal") window.location.hash = "#/personal";
    else setCurrentTab(tabId);
    setIsOpenInput(false);
  };
  const testId = (id: string) => (id === "registrations" ? "nav-registrations" : id === "personal" ? "nav-personal" : id === "elections" ? "nav-elections" : id === "civic" ? "nav-civic" : id === "media" ? "nav-media" : undefined);
  const ThemeIcon = THEME_ICON[theme];

  return (
    <nav id="app-navbar" className="sticky top-0 z-50 bg-[#F9F7F2] text-[#121212] border-b border-black shadow-none font-sans">
      <div className="@container max-w-7xl mx-auto px-4 max-[374px]:px-3 sm:px-6 lg:px-8">
        {/* wraps only for large text: the threshold is in rem, so it grows with the text size while a phone at normal size keeps one row */}
        <div className="flex items-center justify-between h-20 @max-[18rem]:flex-wrap @max-[18rem]:h-auto @max-[18rem]:min-h-20 @max-[18rem]:py-1 @max-[18rem]:gap-y-1">
          <div className="flex items-center space-x-2 sm:space-x-3 cursor-pointer min-w-0 shrink" onClick={() => handleNavClick("home")}>
            <div className="border border-black p-1.5 sm:p-2 bg-black text-[#F9F7F2] flex items-center justify-center shrink-0">
              <Activity className="w-5 h-5" />
            </div>
            <div className="hidden sm:flex flex-col min-w-0">
              <span className="font-sans font-black text-[10px] sm:text-xs tracking-[0.15em] sm:tracking-[0.25em] uppercase text-black leading-none mb-1 truncate">PEOPLE PULSE</span>
              <span className="font-serif italic text-xs sm:text-sm text-[#121212] tracking-wide leading-none truncate">{lang === "te" ? config.nameTe : config.name}</span>
            </div>
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 ml-auto mr-1 sm:mr-2 lg:mr-4 shrink-0">
            <select
              data-testid="state-switcher"
              aria-label={t("state.label")}
              value={state}
              onChange={(e) => { if (isStateCode(e.target.value)) setState(e.target.value); }}
              // phones: mixed case and no letter spacing, so the whole state name fits
              className="border border-black bg-transparent text-[10px] font-bold normal-case tracking-normal sm:uppercase sm:tracking-wider py-1.5 px-1 sm:px-1.5 max-w-[8rem] sm:max-w-[9rem]"
            >
              {Object.values(STATES).map((s) => (
                <option key={s.code} value={s.code}>{lang === "te" ? s.nameTe : s.name}</option>
              ))}
            </select>
            <button
              type="button"
              data-testid="lang-toggle"
              onClick={() => setLang(lang === "en" ? "te" : "en")}
              className="border border-black px-1.5 sm:px-2 py-1.5 text-[10px] font-bold uppercase tracking-normal sm:tracking-wider bg-transparent hover:bg-black hover:text-[#F9F7F2] cursor-pointer"
            >
              {t("lang.toggle")}
            </button>
          </div>

          <div className="hidden lg:flex items-center space-x-4">
            <button
              type="button"
              onClick={() => setTheme(NEXT_THEME[theme])}
              className="flex items-center space-x-1.5 text-[10px] tracking-[0.15em] font-bold uppercase border border-black px-3 py-1.5 hover:bg-black hover:text-[#F9F7F2] transition-colors bg-transparent text-[#121212]"
              title="Toggle theme"
            >
              <ThemeIcon className="w-3.5 h-3.5" />
              <span>{THEME_LABEL[theme]}</span>
            </button>
            {signedIn && (who || photo) && <UserChip name={who} photo={photo} showName />}
            <button
              type="button"
              data-testid={signedIn ? "sign-out" : "sign-in"}
              onClick={signedIn ? () => void logout() : () => handleNavClick("civic")}
              className="text-[10px] tracking-[0.2em] font-bold uppercase border border-black bg-black text-[#F9F7F2] px-4 py-1.5 hover:bg-transparent hover:text-black transition-colors"
            >
              {signedIn ? t("nav.signout") : t("nav.signin")}
            </button>
          </div>

          <div className="flex items-center lg:hidden space-x-1 shrink-0">
            {signedIn && (who || photo) && <UserChip name={who} photo={photo} />}
            <button
              type="button"
              data-testid={signedIn ? "sign-out-mobile" : "sign-in-mobile"}
              onClick={signedIn ? () => void logout() : () => handleNavClick("civic")}
              className="p-1.5 border border-black bg-black text-[#F9F7F2] text-[10px] font-bold uppercase tracking-normal max-[359px]:hidden" /* too narrow: it is in the menu */
            >
              {signedIn ? t("nav.signout") : t("nav.signin")}
            </button>
            <button
              type="button"
              onClick={() => setTheme(NEXT_THEME[theme])}
              className="p-1.5 border border-black bg-transparent text-black flex items-center justify-center"
              title="Toggle theme"
              aria-label="Toggle theme"
            >
              <ThemeIcon className="w-4 h-4" />
            </button>
            <button
              id="mobile-menu-toggle"
              aria-label="Toggle navigation menu"
              aria-expanded={isOpenInput}
              onClick={() => setIsOpenInput(!isOpenInput)}
              className="p-1.5 border border-black bg-transparent text-black"
            >
              {isOpenInput ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>

      {isDesktop && (
        <div className="bg-transparent border-t border-black/15">
          <div className="max-w-7xl mx-auto px-4">
            <div className="flex flex-wrap py-1">
              {navItems.map((item) => (
                <button
                  key={item.id} data-testid={testId(item.id)} aria-label={"aria" in item ? item.aria : undefined}
                  onClick={() => handleNavClick(item.id)}
                  data-label={item.label}
                  // the hidden bold copy (::after) keeps the tab as wide as its bold form, so the heavier hover weight does not push the other tabs sideways
                  className={`inline-flex flex-col items-center px-3 py-3 text-[10px] sm:text-[11px] tracking-[0.15em] uppercase transition-colors relative no-underline after:content-[attr(data-label)] after:block after:h-0 after:overflow-hidden after:invisible after:font-black after:pointer-events-none ${
                    currentTab === item.id ? "text-black font-black" : "text-[#121212]/60 font-semibold hover:text-black hover:font-black"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {isOpenInput && !isDesktop && (
        <div id="mobile-navigation" className="bg-[#F9F7F2] border-t border-black/30 px-2 pt-2 pb-4 space-y-1">
          {navItems.map((item) => (
            <button
              key={item.id} data-testid={testId(item.id)} aria-label={"aria" in item ? item.aria : undefined}
              onClick={() => handleNavClick(item.id)}
              className={`w-full text-left block px-3 py-2.5 text-[11px] font-bold tracking-widest uppercase border-b border-black/5 ${
                currentTab === item.id ? "bg-black text-white" : "text-[#121212] hover:bg-black/5"
              }`}
            >
              {item.label}
            </button>
          ))}
          <div className="pt-3 px-3">
            <button
              type="button"
              onClick={signedIn ? () => void logout() : () => handleNavClick("civic")}
              className="w-full text-center border border-black bg-black text-[#F9F7F2] py-2 text-[10px] font-bold tracking-widest uppercase"
            >
              {signedIn ? t("nav.signout") : t("nav.signin")}
            </button>
          </div>
        </div>
      )}
    </nav>
  );
}
