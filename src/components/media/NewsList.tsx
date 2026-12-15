import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { mediaApi, type NewsItem, type NewsPayload } from "../../api/mediahub";
import { mediaV2 } from "../../api/mediaV2";
import { appendUnique } from "./mediaV2Logic";
import { useT } from "../../i18n";
import { useStateCtx } from "../../state/StateContext";
import ReportButton from "./ReportButton";
import { mediaText as mt, type MediaKey } from "./mediaText";
import { NEWS_LANGS, RETRY_EVERY_MS, filterByLang, headlinesOnly, retrySoon, type NewsLang } from "./playerLogic";

const VIEW_KEY = "pp-news-view";
type View = "tiles" | "swipe";
const readView = (): View | null => { try { const v = sessionStorage.getItem(VIEW_KEY); return v === "tiles" || v === "swipe" ? v : null; } catch { return null; } };
const LANG_KEY = "pp-news-lang";
const readLang = (): NewsLang => { try { const v = sessionStorage.getItem(LANG_KEY); return NEWS_LANGS.find((x) => x === v) ?? "all"; } catch { return "all"; } };
const REFRESH_MS = 5 * 60_000;
/** The news is read a page at a time (S-307): this many items, then "Load more" asks for the next page by cursor. */
const NEWS_PAGE = 30;

/** True on a phone-sized screen (the swipe feed is the default there). */
function useIsPhone(): boolean {
  const q = "(max-width: 767px)";
  const [m, setM] = useState(() => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(q).matches);
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    on(); mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return m;
}

function useWhen(n: NewsItem) {
  const { lang } = useT();
  const outlet = (lang === "te" && n.outlet_te) || n.outlet_en;
  const when = new Date(n.published_at).toLocaleString(lang === "te" ? "te-IN" : "en-IN", { dateStyle: "medium", timeStyle: "short" });
  return { lang, outlet, when };
}

/** A link to the publisher, in a new tab, with no referrer and no opener. A click is counted as a plain number, never against a person. */
function PublisherLink({ n }: { n: NewsItem }) {
  const { lang } = useT();
  return (
    <a data-testid="news-link" href={n.link} target="_blank" rel="noopener noreferrer" className="underline text-sm font-bold inline-flex min-h-[44px] items-center"
      onClick={() => { mediaApi.click("news", n.id).catch(() => undefined); }}>{mt(lang, "m.open.pub")}</a>
  );
}

/** A tile: outlet, time and headline, with a button that opens the snippet and the report control. The publisher link is always there. */
function Tile({ n }: { n: NewsItem }) {
  const { lang, outlet, when } = useWhen(n);
  const t = (k: MediaKey) => mt(lang, k);
  const [open, setOpen] = useState(false);
  const bodyId = `news-body-${n.id}`;
  return (
    <li data-testid="news-item" data-open={open} className="border border-black/40 p-3 flex flex-col gap-2 bg-white/40 min-w-0">
      <p className="text-xs">{t("m.from")} <span data-testid="news-outlet">{outlet}</span> · <time dateTime={n.published_at}>{when}</time></p>
      <p className={`font-bold break-words ${open ? "" : "line-clamp-3"}`} data-testid="news-title">{n.title}</p>
      {open && (
        <div id={bodyId} data-testid="news-body" className="space-y-2">
          {n.snippet && <p className="text-sm break-words" data-testid="news-snippet">{n.snippet}</p>}
          <ReportButton kind="news" id={n.id} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 mt-auto">
        <button type="button" data-testid="news-expand" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => setOpen(!open)}
          className="text-sm font-bold border border-black px-3 min-h-[44px]">{open ? t("m.collapse") : t("m.expand")}</button>
        <PublisherLink n={n} />
      </div>
    </li>
  );
}

/** One full-screen story of the swipe feed: everything is on the card, nothing to open. */
function Card({ n, i, total }: { n: NewsItem; i: number; total: number }) {
  const { lang, outlet, when } = useWhen(n);
  const t = (k: MediaKey) => mt(lang, k);
  return (
    <li data-testid="news-item" data-index={i} aria-label={`${t("m.story")} ${i + 1} / ${total}`} className="snap-start snap-always h-full shrink-0 border border-black p-4 flex flex-col gap-3 bg-white overflow-hidden">
      <p className="text-xs">{t("m.from")} <span data-testid="news-outlet" className="font-bold">{outlet}</span> · <time dateTime={n.published_at}>{when}</time></p>
      {/* A short screen cuts the text, never the links under it. */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <p className="shrink-0 font-serif text-2xl leading-snug font-bold break-words line-clamp-6" data-testid="news-title">{n.title}</p>
        {n.snippet && <p className="text-base break-words line-clamp-6" data-testid="news-snippet">{n.snippet}</p>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 pr-14">
        <PublisherLink n={n} />
        <ReportButton kind="news" id={n.id} />
      </div>
    </li>
  );
}

/** Instagram-style feed for a phone: one story per screen, swipe up for the next. Native scroll snapping, so it feels like the platform; keys and buttons do the same. */
const SWIPE_STEP = 40, TILE_STEP = 30;
function SwipeFeed({ all }: { all: NewsItem[] }) {
  const { lang } = useT();
  const t = (k: MediaKey) => mt(lang, k);
  const box = useRef<HTMLUListElement>(null);
  const [at, setAt] = useState(0);
  const [limit, setLimit] = useState(SWIPE_STEP); // only the first stories are drawn; more are added as the reader nears the end
  const items = all.slice(0, limit);
  useEffect(() => { if (at >= limit - 3 && limit < all.length) setLimit((l) => l + SWIPE_STEP); }, [at, limit, all.length]);
  const go = useCallback((d: number) => {
    const el = box.current;
    if (!el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ top: d * el.clientHeight, behavior: reduce ? "auto" : "smooth" });
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting && e.intersectionRatio > 0.6) setAt(Number((e.target as HTMLElement).dataset.index)); }, { root: el, threshold: [0.6] });
    el.querySelectorAll("[data-index]").forEach((c) => io.observe(c));
    return () => io.disconnect();
  }, [items]);
  // The feed takes what is left of the screen below it, so a whole story is visible without scrolling the page.
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const fit = () => { const el = box.current; if (el) setHeight(Math.max(288, Math.floor(window.innerHeight - (el.getBoundingClientRect().top + window.scrollY) - 8))); };
    fit();
    window.addEventListener("resize", fit);
    const ro = "ResizeObserver" in window ? new ResizeObserver(fit) : null; // the preview banner arrives after the first draw
    ro?.observe(document.body);
    return () => { window.removeEventListener("resize", fit); ro?.disconnect(); };
  }, []);
  const onKey = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return; // keys inside a card (the report form) are theirs
    if (e.key === "ArrowDown" || e.key === "PageDown" || e.key === " ") { e.preventDefault(); go(1); }
    else if (e.key === "ArrowUp" || e.key === "PageUp") { e.preventDefault(); go(-1); }
  };
  return (
    <div data-testid="news-swipe" className="space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span data-testid="news-swipe-hint">{t("m.swipe.hint")}</span>
        <span data-testid="news-swipe-count" aria-live="off">{at + 1} / {all.length}</span>
      </div>
      <div className="relative">
        <ul ref={box} tabIndex={0} role="list" aria-label={t("m.news.h")} onKeyDown={onKey} data-testid="news-swipe-feed"
          style={height ? { height } : undefined}
          className="h-[calc(100dvh-24rem)] min-h-[18rem] overflow-y-auto snap-y snap-mandatory overscroll-contain flex flex-col gap-3 list-none p-0 m-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-black">
          {items.map((n, i) => <Fragment key={n.id}><Card n={n} i={i} total={all.length} /></Fragment>)}
        </ul>
        <div className="absolute right-2 bottom-2 flex flex-col gap-2">
          <button type="button" data-testid="news-prev" aria-label={t("m.prev")} disabled={at === 0} onClick={() => go(-1)} className="min-h-[44px] min-w-[44px] border border-black bg-white font-bold disabled:opacity-40">↑</button>
          <button type="button" data-testid="news-next" aria-label={t("m.next")} disabled={at >= all.length - 1} onClick={() => go(1)} className="min-h-[44px] min-w-[44px] border border-black bg-white font-bold disabled:opacity-40">↓</button>
        </div>
      </div>
    </div>
  );
}

/** Daily news (S-226): headlines from sources an admin switched on after recording our permission. Each item links to its publisher. */
export default function NewsList() {
  const { lang } = useT();
  const { state } = useStateCtx();
  const t = (k: MediaKey) => mt(lang, k);
  const phone = useIsPhone();
  const [chosen, setChosen] = useState<View | null>(readView);
  const view: View = phone ? (chosen ?? "swipe") : "tiles";
  const pick = (v: View) => { setChosen(v); try { sessionStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ } };
  const [data, setData] = useState<NewsPayload | null>(null);
  const [failed, setFailed] = useState(false);
  const [waiting, setWaiting] = useState(false); // empty because the first read of the feeds is still running
  const [attempt, setAttempt] = useState(0);
  const [next, setNext] = useState<string | null>(null); // the cursor of the next page; null on the last
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreFail, setMoreFail] = useState(false);
  const have = useRef<string | null>(null); // the state whose first page is on screen
  const [shown, setShown] = useState(TILE_STEP);
  const [choice, setChoice] = useState<NewsLang>(readLang);
  const pickLang = (l: NewsLang) => { setChoice(l); setShown(TILE_STEP); try { sessionStorage.setItem(LANG_KEY, l); } catch { /* ignore */ } };
  useEffect(() => {
    let live = true, soon = false, timer = 0;
    const started = Date.now();
    const next = () => { setWaiting(soon); timer = window.setTimeout(load, soon ? RETRY_EVERY_MS : REFRESH_MS); };
    const load = () => mediaV2.news({ state, limit: NEWS_PAGE }).then(({ body: d, revalidated }) => {
      if (!live) return;
      // Answered 304 while a page is already shown: nothing changed, so the pages the reader has loaded stay.
      if (!(revalidated && have.current === (state ?? ""))) { setData(d as NewsPayload); setNext(d.next_cursor ?? null); have.current = state ?? ""; }
      setFailed(false);
      // A source that has never been read is reported as stale.
      soon = retrySoon(!headlinesOnly(d.items).length, d.sources.some((s) => s.stale), Date.now() - started);
      next();
    }).catch(() => { if (!live) return; setFailed(true); soon = soon && retrySoon(true, true, Date.now() - started); next(); });
    load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [state, attempt]);
  const loadMore = () => {
    if (next === null || moreBusy) return;
    setMoreBusy(true); setMoreFail(false);
    mediaV2.news({ state, limit: NEWS_PAGE, cursor: next }).then(({ body }) => {
      setData((d) => (d ? { ...d, items: appendUnique(d.items, body.items ?? []) } : d));
      setShown((s) => s + (body.items?.length ?? 0));
      setNext(body.next_cursor ?? null);
    }).catch(() => setMoreFail(true)).finally(() => setMoreBusy(false));
  };
  if (failed && !data) return (
    <div className="space-y-2">
      <p role="alert" data-testid="news-fail" className="text-sm font-bold">{t("m.news.fail")}</p>
      <button type="button" data-testid="news-retry" onClick={() => { setFailed(false); setAttempt(attempt + 1); }} className="border border-black px-4 min-h-[44px] font-bold text-sm">{t("m.retry")}</button>
    </div>
  );
  if (!data) return <p role="status" data-testid="news-loading" className="text-sm">{t("m.news.loading")}</p>;
  const payload = data as NewsPayload; // the repo has no React types, so state is untyped
  const items = headlinesOnly(payload.items);
  const more = next === null ? null : (
    <div className="space-y-2">
      <button type="button" data-testid="news-load-more" disabled={moreBusy} onClick={loadMore} className="border border-black px-4 min-h-[44px] font-bold text-sm disabled:opacity-60">{t("m.loadmore")}</button>
      {moreFail && <p role="alert" data-testid="news-load-more-fail" className="text-sm font-bold">{t("m.loadmore.fail")}</p>}
    </div>
  );
  if (!items.length) return (
    <div className="space-y-2" data-testid="media-news-empty">
      <h3 className="text-lg font-bold">{t("m.news.h")}</h3>
      <p className="text-sm">{t("m.news.none")}</p>
      {waiting && <p role="status" data-testid="news-reading" className="text-sm font-bold">{t("m.reading")}</p>}
      {more}
    </div>
  );
  const digest = filterByLang(headlinesOnly(payload.digest), choice);
  const top = new Set(digest.map((d) => d.id));
  const rest = filterByLang(items, choice).filter((n) => !top.has(n.id));
  const stale = data.sources.filter((s) => s.stale);
  const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3 items-start list-none p-0 m-0";
  const toggle = (on: boolean) => `min-h-[44px] px-3 text-sm font-bold border border-black ${on ? "bg-black text-white" : ""}`;
  const pubnote = <p className="text-xs" data-testid="news-pubnote">{t("m.pubnote")}</p>;
  return (
    <div className="space-y-2 sm:space-y-4" data-testid="news-list" data-view={view}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={phone ? "sr-only" : "text-lg font-bold"}>{t("m.news.h")}</h3>
        <div role="group" aria-label={t("m.lang")} className="flex">
          {NEWS_LANGS.map((l) => (
            <button key={l} type="button" data-testid={`news-lang-${l}`} aria-pressed={choice === l} onClick={() => pickLang(l)} className={toggle(choice === l)}>{t(`m.lang.${l}` as MediaKey)}</button>
          ))}
        </div>
        {phone && (
          <div role="group" aria-label={t("m.view")} className="flex">
            {(["swipe", "tiles"] as const).map((v) => (
              <button key={v} type="button" data-testid={`news-view-${v}`} aria-pressed={view === v} onClick={() => pick(v)} className={toggle(view === v)}>{t(v === "swipe" ? "m.view.swipe" : "m.view.tiles")}</button>
            ))}
          </div>
        )}
      </div>
      {/* Notes: open text on a wide screen, folded on a phone so that the first headline is on the first screen. */}
      <div className="flex flex-wrap items-start gap-x-4 gap-y-1 md:flex-col">
        {phone ? (
          <details data-testid="news-about" className="text-xs">
            <summary className="cursor-pointer py-1.5 font-bold underline">{t("m.about")}</summary>
            {pubnote}
          </details>
        ) : pubnote}
        {stale.length > 0 && (
          <details data-testid="news-stale" className="text-xs">
            <summary className="cursor-pointer py-1.5 font-bold underline">{t("m.stale.n").replace("{n}", String(stale.length))}</summary>
            <p className="break-words">{t("m.stale")} {stale.map((s) => (lang === "te" && s.name_te) || s.name_en).join(", ")}</p>
          </details>
        )}
      </div>
      {!digest.length && !rest.length ? <p data-testid="news-lang-empty" role="status" className="text-sm">{t("m.news.langnone")}</p>
        : view === "swipe" ? <Fragment key={choice}><SwipeFeed all={[...digest, ...rest]} /></Fragment> : (
        <>
          {digest.length > 0 && (
            <section aria-labelledby="news-top-h" className="space-y-2" data-testid="news-digest">
              <h4 id="news-top-h" className="font-bold">{t("m.top")}</h4>
              <ul className={grid}>{digest.map((n) => <Fragment key={n.id}><Tile n={n} /></Fragment>)}</ul>
            </section>
          )}
          {rest.length > 0 && (
            <section aria-labelledby="news-more-h" className="space-y-2">
              <h4 id="news-more-h" className="font-bold">{t("m.more")}</h4>
              <ul className={grid}>{rest.slice(0, shown).map((n) => <Fragment key={n.id}><Tile n={n} /></Fragment>)}</ul>
              {rest.length > shown && <button type="button" data-testid="news-show-more" onClick={() => setShown(shown + TILE_STEP)} className="border border-black px-4 min-h-[44px] font-bold text-sm">{t("m.showmore")} ({rest.length - shown})</button>}
            </section>
          )}
        </>
      )}
      {(view === "swipe" || rest.length <= shown) && more}
    </div>
  );
}
