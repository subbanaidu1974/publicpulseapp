import { Fragment, useEffect, useRef, useState } from "react";
import { mediaApi } from "../../api/mediahub";
import { useT } from "../../i18n";
import ReportButton from "./ReportButton";
import { mediaText as mt, type MediaKey } from "./mediaText";
import { liveText as lt, type LiveKey } from "./liveText";
import { autoCandidates, autoPick, groupLive, nextChannel, playable, playerSignal, youtubeEmbedOf, STALL_MS, type LiveRow } from "./liveLogic";

const YT = "https://www.youtube-nocookie.com";
const action = "inline-flex min-h-[44px] items-center border px-3 py-1 text-sm font-bold";

/** YouTube's no-cookie embed. It reports its state to the page by message once we say we are listening; no script from YouTube is loaded into this page. */
function YouTubeFrame({ embed, name, onError, onPlaying }: { embed: string; name: string; onError: () => void; onPlaying: () => void }) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const heard = useRef(false);
  const retry = useRef<number | undefined>(undefined);
  const handlers = useRef({ onError, onPlaying });
  handlers.current = { onError, onPlaying };
  useEffect(() => {
    const on = (ev: MessageEvent) => {
      const w = frame.current?.contentWindow;
      if (!w || ev.origin !== YT || ev.source !== w) return;
      heard.current = true;
      const s = playerSignal(ev.data);
      if (s === "error") handlers.current.onError();
      else if (s === "playing") handlers.current.onPlaying();
    };
    window.addEventListener("message", on);
    return () => { window.removeEventListener("message", on); window.clearInterval(retry.current); };
  }, []);
  const say = () => {
    const w = frame.current?.contentWindow;
    w?.postMessage(JSON.stringify({ event: "listening", id: "live", channel: "widget" }), YT);
    for (const e of ["onStateChange", "onError"]) w?.postMessage(JSON.stringify({ event: "command", func: "addEventListener", args: [e], id: "live", channel: "widget" }), YT);
  };
  // The player can finish loading before it is ready to hear us, so we repeat for a few seconds until it answers.
  const listen = () => {
    let left = 10;
    window.clearInterval(retry.current);
    say();
    retry.current = window.setInterval(() => { if (heard.current || --left <= 0) window.clearInterval(retry.current); else say(); }, 500);
  };
  return <iframe ref={frame} onLoad={listen} data-testid="live-yt-frame" title={name} src={`${YT}/embed/${embed}rel=0&playsinline=1&autoplay=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`} referrerPolicy="strict-origin-when-cross-origin" sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox" allow="fullscreen; autoplay" allowFullScreen className="absolute inset-0 h-full w-full border-0" />;
}

/** The two ways on when a channel does not play: its stream on YouTube, or the following channel. */
function Ways({ c, onNext, tone }: { c: LiveRow; onNext: (() => void) | null; tone: string }) {
  const { lang } = useT();
  const l = (k: LiveKey) => lt(lang, k);
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {youtubeEmbedOf(c.stream_url) && <a data-testid="live-youtube" href={c.stream_url!} target="_blank" rel="noopener noreferrer" className={`${action} ${tone}`} onClick={() => { mediaApi.click("live", c.id).catch(() => undefined); }}>{l("l.openyt")}</a>}
      {onNext && <button type="button" data-testid="live-next" onClick={onNext} className={`${action} ${tone}`}>{l("l.next")}</button>}
    </div>
  );
}

/** The embedded live player (stage). Nothing is requested from the channel or YouTube until the person taps Play, or the tab starts a channel for them. */
function Stage({ c, name, start, auto, failed, onFail, onNext }: { c: LiveRow; name: string; start: boolean; auto: boolean; failed: boolean; onFail: () => void; onNext: (() => void) | null }) {
  const { lang } = useT();
  const t = (k: MediaKey) => mt(lang, k);
  const l = (k: LiveKey) => lt(lang, k);
  const [on, setOn] = useState(start);
  const [playing, setPlaying] = useState(false);
  const [slow, setSlow] = useState(false);
  const embed = youtubeEmbedOf(c.stream_url);
  const down = !playable(c) || failed;
  const shown = on && !down;
  useEffect(() => {
    setPlaying(false); setSlow(false);
    if (!shown || !embed) return;
    const timer = window.setTimeout(() => setSlow(true), STALL_MS);
    return () => window.clearTimeout(timer);
  }, [shown, embed]);
  return (
    <div className="space-y-2" data-testid="live-stage">
      <div className="relative flex w-full aspect-video flex-col items-center justify-center bg-black text-white">
        {shown && embed && <YouTubeFrame embed={embed} name={name} onError={onFail} onPlaying={() => setPlaying(true)} />}
        {shown && !embed && <video data-testid="live-video" aria-label={name} src={c.stream_url ?? undefined} controls preload="none" playsInline className="absolute inset-0 h-full w-full" onError={onFail} />}
        {!shown && (
          <div className="flex flex-col items-center gap-2 p-3 text-center">
            <p className="font-bold break-words">{name}</p>
            {down
              ? <><p role="status" data-testid="live-down" className="text-sm font-bold">{failed ? l("l.refused") : t("m.live.down")}</p><Ways c={c} onNext={onNext} tone="border-white" /></>
              : <button type="button" data-testid="live-play" onClick={() => setOn(true)} className="border border-white px-4 py-2 font-bold min-h-[44px]">{t("m.live.play")}</button>}
          </div>
        )}
      </div>
      {shown && embed && slow && !playing && (
        <div role="status" data-testid="live-stalled" className="space-y-1 border border-black p-2 text-center">
          <p className="text-xs">{l("l.stalled")}</p>
          <Ways c={c} onNext={onNext} tone="border-black" />
        </div>
      )}
      {!on && !down && <p className="text-xs">{t("m.yt.note")}</p>}
      {shown && auto && <p className="text-xs" data-testid="live-auto-note">{t("m.live.auto")}</p>}
      {shown && <button type="button" data-testid="live-hide" onClick={() => setOn(false)} className="border border-black px-3 py-1 text-sm font-bold min-h-[44px]">{t("m.live.hide")}</button>}
    </div>
  );
}

/**
 * Live channels (S-228, S-297): channels that confirmed we may show them. A player stage on top, the channel list below it by language; the official site is always offered.
 * `autoStart` is true only when the person has just chosen the Live tab (not when the tab is restored on a reload): then a default Telugu channel starts at once,
 * and if YouTube refuses it the following candidate is tried. A refused channel is marked for this page view only; nothing about it is stored or sent.
 */
export default function LiveList({ autoStart = false }: { autoStart?: boolean }) {
  const { lang } = useT();
  const t = (k: MediaKey) => mt(lang, k);
  const l = (k: LiveKey) => lt(lang, k);
  const [list, setList] = useState<LiveRow[] | null>(null);
  const [sel, setSel] = useState<{ id: string; play: boolean } | null>(null);
  const [failed, setFailed] = useState<string[]>([]); // channel ids refused in this page view
  const top = useRef<HTMLDivElement | null>(null);
  useEffect(() => { let live = true; mediaApi.live().then((r) => { if (live) setList(r.channels); }).catch(() => { if (live) setList([]); }); return () => { live = false; }; }, []);
  if (!list) return <p role="status" className="text-sm">…</p>;
  if (!list.length) return (
    <div className="space-y-2" data-testid="media-live-empty">
      <h3 className="text-lg font-bold">{t("m.live.h")}</h3>
      {/* The player is always on the tab; with no channel cleared yet it is an empty stage with the reason. */}
      <div data-testid="live-stage-empty" className="flex w-full aspect-video items-center justify-center bg-black p-4 text-center text-white"><p className="text-sm">{t("m.live.none")}</p></div>
    </div>
  );
  const nameOf = (c: LiveRow) => (lang === "te" && c.name_te) || c.name_en;
  const groups = groupLive(list);
  const ordered = groups.flatMap((g) => g.channels);
  const candidates = autoCandidates(ordered);
  const refused = new Set<string>(failed);
  // Only an automatic start moves past a refused channel by itself.
  const first = autoStart ? autoPick(candidates, refused) : candidates[0] ?? null;
  const cur = ordered.find((c) => c.id === sel?.id) ?? first ?? ordered.find(playable) ?? ordered[0];
  const auto = autoStart && sel === null && !!first;
  const next = nextChannel(ordered, cur.id, refused);
  const show = (id: string, play: boolean) => { setSel({ id, play }); top.current?.scrollIntoView({ block: "nearest" }); };
  return (
    <div className="space-y-3" data-testid="live-list">
      <h3 className="sr-only">{t("m.live.h")}</h3>
      <div ref={top} className="space-y-2">
        <Fragment key={cur.id}><Stage c={cur} name={nameOf(cur)} start={auto || !!sel?.play} auto={auto} failed={refused.has(cur.id)}
          onFail={() => setFailed((f: string[]) => (f.includes(cur.id) ? f : [...f, cur.id]))} onNext={next ? () => show(next.id, true) : null} /></Fragment>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <p className="font-bold break-words" data-testid="live-current">{nameOf(cur)}</p>
          <Fragment key={cur.id}><ReportButton kind="live" id={cur.id} /></Fragment>
        </div>
      </div>
      <p className="text-xs">{t("m.live.note")}</p>
      {groups.map(({ group, channels }) => (
        <section key={group} aria-labelledby={`live-g-${group}`} data-testid="live-group" data-group={group} className="space-y-2">
          <h4 id={`live-g-${group}`} className="text-sm font-bold">{l(`l.group.${group}`)}</h4>
          <ul className="grid gap-2 sm:grid-cols-2">
            {channels.map((c) => (
              <li key={c.id} data-testid="live-channel" data-current={c.id === cur.id ? "1" : "0"} data-unavailable={refused.has(c.id) ? "1" : "0"} className={`flex min-w-0 items-center gap-2 border border-black px-2 ${c.id === cur.id ? "border-2" : ""}`}>
                <button type="button" data-testid="live-pick" aria-current={c.id === cur.id ? "true" : undefined} onClick={() => show(c.id, false)} className="min-w-0 flex-1 py-1 text-left text-sm font-bold break-words min-h-[44px]">
                  <span data-testid="live-name" className="block">{nameOf(c)}</span>
                  {refused.has(c.id) && <span data-testid="live-unavailable" className="block text-xs font-normal">{l("l.unavailable")}</span>}
                </button>
                {/* The channel's own site is always offered. We never host or re-stream; a stream plays here only if the channel gave an official stream address. */}
                <a data-testid="live-link" href={c.site_url} target="_blank" rel="noopener noreferrer" aria-label={`${l("l.site")}: ${nameOf(c)}`} className="inline-flex min-h-[44px] max-w-[40%] shrink-0 items-center text-right text-xs font-bold underline" onClick={() => { mediaApi.click("live", c.id).catch(() => undefined); }}>{l("l.site")}</a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
