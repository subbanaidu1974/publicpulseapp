import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import ReportButton from "./ReportButton";
import { VideoSources } from "./VideoCards";
import { mediaApi, type NewsItem } from "../../api/mediahub";
import { tokenStore } from "../../api/civic";
import { mediaV2, type VideoV2 } from "../../api/mediaV2";
import { appendUnique, libraryEntry } from "./mediaV2Logic";
import { videocastApi, type VideoItem } from "../../api/videocast";
import { useT } from "../../i18n";
import { useStateCtx } from "../../state/StateContext";
import { mediaText as mt, type MediaKey } from "./mediaText";
import { buildPlaylist, followingEntry, latestEntry, recentOnly, youtubeFinished, stepEntry, retrySoon, rowsToDraw, RETRY_EVERY_MS, WATCH_PAGE, WATCH_RECENT_HOURS, type WatchEntry } from "./playerLogic";

type Filter = "all" | "own" | "youtube";
const YT = "https://www.youtube-nocookie.com";

/** The picture beside a row: YouTube's own thumbnail for a YouTube video (loaded only as the row comes into view, with no referrer), else a drawn tile. */
function Tile({ e }: { e: WatchEntry }) {
  const [broken, setBroken] = useState(false);
  return (
    <span aria-hidden="true" className={`relative grid shrink-0 place-items-center overflow-hidden rounded-xl text-white w-[120px] sm:w-[168px] aspect-video ${e.kind === "own" ? "bg-gradient-to-br from-neutral-900 to-neutral-600" : "bg-gradient-to-br from-red-900 to-neutral-800"}`}>
      {e.kind === "own" && e.poster && !broken && <img data-testid="wp-poster" alt="" src={e.poster} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="absolute inset-0 h-full w-full object-cover" />}
      {e.kind === "youtube" && !broken && <img data-testid="wp-thumb" alt="" src={`https://i.ytimg.com/vi/${e.src}/mqdefault.jpg`} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="absolute inset-0 h-full w-full object-cover" />}
      <span className="relative grid h-9 w-9 place-items-center rounded-full bg-black/60"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5v14l11-7z" /></svg></span>
      <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1 text-[10px] font-bold">{e.kind === "own" ? (e.media === "audio" ? "♪" : "▶") : "YouTube"}</span>
    </span>
  );
}

/**
 * Watch tab, laid out like a video site's watch page: a large rounded stage with the title, the channel row and a description box under it, and a list of
 * related videos with filter chips beside it (below it on a phone). The list is our own approved videos (signed-in members) plus YouTube videos from news
 * sources an admin switched on. Own videos play from their file; YouTube videos load only YouTube's no-cookie embed once a row is chosen.
 * The latest video starts when the reader chooses the tab, and when a video finishes the next one in the list starts (a checkbox turns that off). No recommendations, nothing remembered about what a person watched.
 */
export default function WatchPlayer({ own, autoStart = false }: { own: VideoItem[]; autoStart?: boolean }) {
  const { lang } = useT();
  const { state } = useStateCtx();
  const t = (k: MediaKey) => mt(lang, k);
  const [news, setNews] = useState<NewsItem[]>([]);
  const [key, setKey] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [err, setErr] = useState(false);
  const [newsDone, setNewsDone] = useState(false);
  const [auto, setAuto] = useState<string | null>(null); // the entry that was started for the reader; cleared by any choice of their own
  const started = useRef(false);
  const [playNext, setPlayNext] = useState(true);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const advanceRef = useRef<() => void>(() => undefined);
  const counted = useRef<string | null>(null);
  const [hours, setHours] = useState<number>(WATCH_RECENT_HOURS);
  const [failed, setFailed] = useState(false);
  const [waiting, setWaiting] = useState(false); // empty because the first read of the feeds is still running
  const [attempt, setAttempt] = useState(0);
  const [limit, setLimit] = useState(WATCH_PAGE);
  // The video library on the v2 list (S-307): a page at a time by cursor, for signed-in members. A revisit sends the validator and is answered 304.
  const [lib, setLib] = useState<VideoV2[]>([]);
  const [libNext, setLibNext] = useState<string | null>(null);
  const [libBusy, setLibBusy] = useState(false);
  const [libFail, setLibFail] = useState(false);
  const [signedIn, setSignedIn] = useState(() => !!tokenStore.get());
  useEffect(() => {
    const on = () => setSignedIn(!!tokenStore.get());
    window.addEventListener("pp-session", on);
    return () => window.removeEventListener("pp-session", on);
  }, []);
  useEffect(() => {
    let live = true;
    if (!signedIn) { setLib([]); setLibNext(null); return; }
    mediaV2.videos().then((r) => { if (!live) return; setLib(r.body.items ?? []); setLibNext(r.body.next_cursor ?? null); setLibFail(false); }).catch(() => undefined);
    return () => { live = false; };
  }, [signedIn]);
  const loadMoreLibrary = () => {
    if (!libNext || libBusy) return;
    setLibBusy(true); setLibFail(false);
    mediaV2.videos({ cursor: libNext }).then((r) => { setLib((have) => appendUnique(have, r.body.items ?? [])); setLibNext(r.body.next_cursor ?? null); }).catch(() => setLibFail(true)).finally(() => setLibBusy(false));
  };
  useEffect(() => {
    let live = true, soon = false, timer = 0;
    const started = Date.now();
    const next = () => { setWaiting(soon); if (soon) timer = window.setTimeout(load, RETRY_EVERY_MS); };
    const load = () => mediaApi.watch(state).then((d) => {
      if (!live) return;
      setNews(d.items); setHours(d.window_hours || WATCH_RECENT_HOURS); setFailed(false); setNewsDone(true);
      soon = retrySoon(!d.items.length, d.sources_pending > 0, Date.now() - started);
      next();
    }).catch(() => { if (!live) return; setFailed(true); setNewsDone(true); soon = soon && retrySoon(true, true, Date.now() - started); next(); });
    load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [state, attempt]);
  const when = (iso: string) => new Date(iso).toLocaleString(lang === "te" ? "te-IN" : "en-IN", { dateStyle: "medium", timeStyle: "short" });
  const list = useMemo(() => recentOnly(buildPlaylist(
    [...own.map((v): WatchEntry => ({ key: "own:" + v.id, kind: "own", title: (lang === "te" && v.title_te) || v.title_en, by: v.credit, src: v.media_url, media: v.kind, note: (lang === "te" && v.note_te) || v.note_en, when: v.live_at ? when(v.live_at) : null, at: v.live_at, captions: v.captions, poster: v.poster_url, hls: v.hls_url })), ...lib.map((v) => libraryEntry(v, lang, when))],
    news.filter((n) => n.youtube).map((n): WatchEntry => ({ key: "yt:" + n.youtube, id: n.id, kind: "youtube", title: n.title, by: (lang === "te" && n.outlet_te) || n.outlet_en, src: n.youtube!, note: n.snippet, when: when(n.published_at), at: n.published_at })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), Date.now(), hours), [own, lib, news, lang, hours]);
  const shown = list.filter((e) => filter === "all" || e.kind === filter);
  // Our own first video is shown ready in the stage (it is from our own server and does not start by itself). A YouTube video waits until a row is chosen.
  const cur = list.find((e) => e.key === key) ?? (key === null && list[0]?.kind === "own" ? list[0] : null);
  // When the reader has just chosen the Watch tab, the latest video starts once. A tab restored after a reload starts nothing.
  useEffect(() => {
    if (!autoStart || !newsDone || started.current) return;
    const l = latestEntry(list);
    if (!l) return;
    started.current = true;
    if (key === null) { setAuto(l.key); setKey(l.key); }
  }, [autoStart, newsDone, list, key]);
  // A YouTube video the reader chooses is counted as one plain number for that item (S-236): no person, once per page view. Automatic starts are not counted.
  const picked = useRef(new Set<string>());
  const count = (e: WatchEntry | null) => { if (e?.kind !== "youtube" || !e.id || picked.current.has(e.id)) return; picked.current.add(e.id); mediaApi.click("news", e.id).catch(() => undefined); };
  const choose = (e: WatchEntry | null) => { started.current = true; setAuto(null); setErr(false); setKey(e ? e.key : null); count(e); };
  const rows = shown.slice(0, rowsToDraw(shown, cur?.key ?? null, limit));
  // The list plays through: when the video in the stage finishes, the following row starts (never wrapping back to the top).
  advanceRef.current = () => {
    if (!playNext || !cur) return;
    const n = followingEntry(shown, cur.key);
    if (!n) return;
    started.current = true; setErr(false); setAuto(n.key); setKey(n.key);
  };
  // YouTube's player reports its state to the page by message once we say we are listening; no script from YouTube is loaded into this page.
  useEffect(() => {
    if (cur?.kind !== "youtube") return;
    let done = false;
    const on = (ev: MessageEvent) => { if (!done && ev.origin === YT && ev.source === frame.current?.contentWindow && youtubeFinished(ev.data)) { done = true; advanceRef.current(); } };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [cur?.key, cur?.kind]);
  const listen = () => {
    const w = frame.current?.contentWindow;
    w?.postMessage(JSON.stringify({ event: "listening", id: "wp", channel: "widget" }), YT);
    for (const e of ["onStateChange", "onError"]) w?.postMessage(JSON.stringify({ event: "command", func: "addEventListener", args: [e], id: "wp", channel: "widget" }), YT);
  };
  const chip = (f: Filter, label: string) => (
    <button key={f} type="button" data-testid={`wp-chip-${f}`} aria-pressed={filter === f} onClick={() => { setFilter(f); setLimit(WATCH_PAGE); }}
      className={`rounded-lg px-3 py-1.5 text-sm font-semibold min-h-[36px] ${filter === f ? "bg-black text-white" : "bg-black/10 text-black"}`}>{label}</button>
  );
  return (
    <section aria-labelledby="wp-h" data-testid="watch-player" className="space-y-3">
      <h3 id="wp-h" className="sr-only">{t("m.wp.h")}</h3>
      <p className="text-xs" data-testid="wp-recent">{t("m.wp.recent").replace("{h}", String(hours))}</p>
      {failed && (
        <div className="space-y-2">
          <p role="alert" data-testid="wp-fail" className="text-sm font-bold">{t("m.wp.fail")}</p>
          <button type="button" data-testid="wp-retry" onClick={() => { setFailed(false); setNewsDone(false); setAttempt(attempt + 1); }} className="border border-black px-4 min-h-[44px] font-bold text-sm">{t("m.retry")}</button>
        </div>
      )}
      {!list.length ? (!newsDone ? <p role="status" className="text-sm" data-testid="wp-loading">{t("m.wp.loading")}</p> : !failed && (
        <div className="space-y-2">
          <p className="text-sm" data-testid="wp-empty">{t("m.wp.none")}</p>
          {waiting && <p role="status" data-testid="wp-reading" className="text-sm font-bold">{t("m.reading")}</p>}
        </div>
      )) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          <div className="space-y-3 min-w-0" data-testid="wp-stage">
            {!cur && <div className="aspect-video w-full overflow-hidden rounded-xl bg-black text-white grid place-items-center p-4 text-center text-sm" data-testid="wp-placeholder">{t("m.wp.pick")}</div>}
            {cur?.kind === "youtube" && <iframe key={cur.key + (cur.key === auto ? ":auto" : "")} data-testid="wp-yt-frame" ref={frame} onLoad={listen} title={cur.title} src={`https://www.youtube-nocookie.com/embed/${cur.src}?rel=0&playsinline=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}${cur.key === auto ? "&autoplay=1" : ""}`} referrerPolicy="strict-origin-when-cross-origin" sandbox="allow-scripts allow-same-origin allow-presentation" allow="fullscreen; autoplay" allowFullScreen className="w-full aspect-video rounded-xl border-0 bg-black" />}
            {cur?.kind === "own" && (
              <video key={cur.key + (cur.key === auto ? ":auto" : "")} data-testid="wp-video" aria-label={cur.title} src={cur.hls || cur.renditions?.length ? undefined : cur.src} poster={cur.poster} controls autoPlay={cur.key === auto} onEnded={() => advanceRef.current()} preload="metadata" playsInline className={cur.media === "audio" ? "w-full h-14 rounded-xl bg-black" : "w-full aspect-video rounded-xl bg-black"}
                onPlay={() => { if (counted.current !== cur.key) { counted.current = cur.key; if (cur.key.startsWith("own:")) videocastApi.view(cur.key.slice(4)).catch(() => undefined); } }} onError={() => setErr(true)}>
                <VideoSources hls={cur.hls} renditions={cur.renditions} file={cur.src} captions={cur.captions} lang={lang} onError={() => setErr(true)} />
              </video>
            )}
            {cur && cur.key === auto && <p className="text-xs" data-testid="wp-auto-note">{t(cur.kind === "youtube" ? "m.wp.auto.yt" : "m.wp.auto")}</p>}
            {cur && <label className="inline-flex items-center gap-2 min-h-[44px] text-sm"><input type="checkbox" data-testid="wp-playnext" checked={playNext} onChange={(e) => setPlayNext(e.target.checked)} />{t("m.wp.playnext")}</label>}
            {err && <p role="alert" className="text-sm font-bold" data-testid="wp-error">{t("m.error.remote")}</p>}
            {cur && (
              <div className="space-y-3">
                <h4 className="text-xl font-bold break-words" data-testid="wp-title">{cur.title}</h4>
                <div className="flex flex-wrap items-center gap-3">
                  <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-black text-white font-bold">{cur.by.trim().charAt(0).toUpperCase()}</span>
                  <div className="min-w-0 flex-1 basis-40"><p className="font-bold leading-tight break-words" data-testid="wp-by">{cur.by}</p><p className="text-xs">{cur.kind === "own" ? t("m.wp.own") : t("m.wp.yt")}</p></div>
                  <div className="flex gap-2">
                    <button type="button" data-testid="wp-prev" onClick={() => choose(stepEntry(list, cur?.key ?? null, -1))} className="rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px]">{t("m.wp.prev")}</button>
                    <button type="button" data-testid="wp-next" onClick={() => choose(stepEntry(list, cur?.key ?? null, 1))} className="rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px]">{t("m.wp.next")}</button>
                  </div>
                </div>
                <div className="rounded-xl bg-black/5 p-3 text-sm space-y-1" data-testid="wp-desc">
                  {cur.when && <p className="font-bold">{cur.when}</p>}
                  <p className="whitespace-pre-line break-words">{cur.note || t("m.wp.nodesc")}</p>
                </div>
                {cur.kind === "youtube" && cur.id && <Fragment key={cur.id}><ReportButton kind="news" id={cur.id} /></Fragment>}
              </div>
            )}
            {!cur && (<div className="flex gap-2"><button type="button" data-testid="wp-prev" onClick={() => choose(stepEntry(list, cur?.key ?? null, -1))} className="rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px]">{t("m.wp.prev")}</button><button type="button" data-testid="wp-next" onClick={() => choose(stepEntry(list, cur?.key ?? null, 1))} className="rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px]">{t("m.wp.next")}</button></div>)}
          </div>
          <div className="min-w-0 space-y-3">
            <div role="group" aria-label={t("m.wp.filters")} className="flex flex-wrap gap-2">{chip("all", t("m.wp.all"))}{chip("own", t("m.wp.own"))}{chip("youtube", t("m.wp.yt"))}</div>
            {shown.some((e) => e.kind === "youtube") && <p className="text-xs" data-testid="wp-thumbs-note">{t("m.wp.thumbs")}</p>}
            <h4 className="sr-only" id="wp-list-h">{t("m.wp.upnext")} ({shown.length})</h4>
            <ul aria-labelledby="wp-list-h" data-testid="wp-list" className="space-y-3 lg:max-h-[75vh] lg:overflow-y-auto">
              {rows.map((e) => (
                <li key={e.key}>
                  <button type="button" data-testid="wp-item" data-kind={e.kind} aria-current={e.key === cur?.key ? "true" : undefined} onClick={() => choose(e)}
                    className={`flex w-full gap-3 rounded-xl p-1.5 text-left min-h-[44px] ${e.key === cur?.key ? "bg-black/10" : "hover:bg-black/5"}`}>
                    <Tile e={e} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-bold leading-snug break-words line-clamp-3">{e.title}</span>
                      <span className="block text-xs pt-1 break-words">{e.by}</span>
                      <span className="block text-xs">{e.kind === "own" ? t("m.wp.own") : t("m.wp.yt")}{e.when ? ` · ${e.when}` : ""}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {shown.length > rows.length && <button type="button" data-testid="wp-more" onClick={() => setLimit(rows.length + WATCH_PAGE)} className="w-full rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px]">{t("m.wp.more")} ({shown.length - rows.length})</button>}
            {libNext !== null && filter !== "youtube" && shown.length <= rows.length && <button type="button" data-testid="wp-load-more" disabled={libBusy} onClick={loadMoreLibrary} className="w-full rounded-full bg-black/10 px-4 py-2 text-sm font-semibold min-h-[44px] disabled:opacity-60">{t("m.loadmore")}</button>}
            {libFail && <p role="alert" data-testid="wp-load-more-fail" className="text-sm font-bold">{t("m.loadmore.fail")}</p>}
          </div>
        </div>
      )}
    </section>
  );
}
