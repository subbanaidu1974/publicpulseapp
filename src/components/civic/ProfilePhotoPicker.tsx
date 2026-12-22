import { useEffect, useRef, useState } from "react";
import { useResidentUploads } from "./useResidentUploads";
import { CivicApiError } from "../../api/civic";
import { profilePhotoApi } from "../../api/profilePhoto";
import { ConvertError, reencodeToJpeg } from "../../lib/mediaConvert";
import { useT } from "../../i18n";
import { Btn, ErrorNote } from "./ui";

// Telugu is machine-drafted and has not been read by a Telugu speaker.
const EN: Record<string, string> = {
  title: "Add a photo (optional)", help: "Only you can see it. It is not shown to anyone else, and it is deleted if you delete your account.",
  pick: "Choose from phone", camera: "Take a picture", use: "Use this photo", another: "Choose another", skip: "Skip for now", remove: "Remove photo", saved: "Photo saved.", removed: "Photo removed.",
  manage: "Profile photo", yours: "Your photo", preview: "Preview of your photo", none: "No photo yet.",
  heic: "This photo format can't be read here. Pick a JPEG or take a new picture.", decode: "That file is not a picture we can read.", big: "That picture is too large. Try a smaller one.",
  limit: "You have added too many photos today. Try again tomorrow.", err: "The photo could not be saved. Please try again.",
};
const TE: Record<string, string> = {
  title: "ఫోటో జోడించండి (ఐచ్ఛికం)", help: "మీకు మాత్రమే కనిపిస్తుంది. మరెవరికీ చూపించబడదు, మీరు ఖాతా తొలగిస్తే ఇదీ తొలగిపోతుంది.",
  pick: "ఫోన్ నుండి ఎంచుకోండి", camera: "ఫోటో తీయండి", use: "ఈ ఫోటోను వాడండి", another: "మరొకటి ఎంచుకోండి", skip: "ఇప్పుడు వద్దు", remove: "ఫోటో తొలగించండి", saved: "ఫోటో సేవ్ అయింది.", removed: "ఫోటో తొలగించబడింది.",
  manage: "ప్రొఫైల్ ఫోటో", yours: "మీ ఫోటో", preview: "మీ ఫోటో ప్రివ్యూ", none: "ఇంకా ఫోటో లేదు.",
  heic: "ఈ ఫోటో ఫార్మాట్ ఇక్కడ చదవలేము. JPEG ఎంచుకోండి లేదా కొత్త ఫోటో తీయండి.", decode: "ఆ ఫైల్ మేము చదవగల ఫోటో కాదు.", big: "ఆ ఫోటో చాలా పెద్దది. చిన్నది ప్రయత్నించండి.",
  limit: "ఈ రోజు మీరు చాలా ఫోటోలు జోడించారు. రేపు మళ్ళీ ప్రయత్నించండి.", err: "ఫోటోను సేవ్ చేయలేకపోయాము. దయచేసి మళ్ళీ ప్రయత్నించండి.",
};
const AVATAR = { maxSide: 512, quality: 0.85, maxBytes: 300_000 };

/**
 * Optional profile photo. Two ways to give one: choose a picture from the phone, or take one with the camera (the phone's own camera opens
 * through the file input's capture hint; on a computer without one it is an ordinary file chooser). The picture is re-encoded to a small JPEG in the
 * browser, which also drops location and camera data, then sent to PUT /identity/photo. mode "signup" ends with Skip; mode "manage" shows the current photo and can remove it.
 */
export default function ProfilePhotoPicker({ mode, onDone }: { mode: "signup" | "manage"; onDone?: () => void }) {
  const { lang } = useT();
  const uploads = useResidentUploads();
  const p = (k: string) => (lang === "te" ? TE[k] : EN[k]) ?? k;
  const [blob, setBlob] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const filePick = useRef<HTMLInputElement>(null);
  const cameraPick = useRef<HTMLInputElement>(null);

  const loadCurrent = () => { profilePhotoApi.url().then((u) => setCurrent((old) => { if (old) URL.revokeObjectURL(old); return u; })); };
  useEffect(() => { if (mode === "manage") loadCurrent(); return () => { setCurrent((old) => { if (old) URL.revokeObjectURL(old); return null; }); }; }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setErr(null); setMsg(null); setBusy(true);
    try {
      const out = await reencodeToJpeg(file, AVATAR);
      setBlob(out); setPreview(URL.createObjectURL(out));
    } catch (e) {
      setBlob(null); setPreview(null);
      setErr(e instanceof ConvertError ? p(e.code === "convert_on_client" ? "heic" : e.code === "too_large" ? "big" : "decode") : p("decode"));
    } finally { setBusy(false); }
  };
  const save = async () => {
    if (!blob) return;
    setErr(null); setBusy(true);
    try {
      await profilePhotoApi.set(blob);
      setBlob(null); setPreview(null); setMsg(p("saved")); loadCurrent();
      onDone?.();
    } catch (e) {
      setErr(e instanceof CivicApiError && e.status === 429 ? p("limit") : e instanceof CivicApiError && e.status === 413 ? p("big") : p("err"));
    } finally { setBusy(false); }
  };
  const remove = async () => {
    setErr(null); setBusy(true);
    try { await profilePhotoApi.remove(); setMsg(p("removed")); loadCurrent(); } catch { setErr(p("err")); } finally { setBusy(false); }
  };

  const shown = preview ?? (mode === "manage" ? current : null);
  // Uploads off: the sign-up step is only a way onward, and a photo saved earlier can still be seen and removed.
  if (uploads === null) return null; // never show one set of buttons and then swap it: a keyboard user's focus would be lost
  if (!uploads) {
    if (mode === "signup") return <div data-testid="photo-signup"><Btn data-testid="photo-skip" onClick={() => onDone?.()}>{p("skip")}</Btn></div>;
    if (!current) return <p className="text-sm" data-testid="photo-none" role={msg ? "status" : undefined}>{msg ?? p("none")}</p>;
    return (
      <div data-testid="photo-manage" className="space-y-3 border border-black p-3">
        <img data-testid="photo-preview" src={current} alt={p("yours")} className="w-24 h-24 rounded-full border border-black object-cover" />
        <Btn secondary data-testid="photo-remove" disabled={busy} onClick={remove}>{p("remove")}</Btn>
        <ErrorNote msg={err} />
      </div>
    );
  }
  return (
    <div data-testid={`photo-${mode}`} className="space-y-3 border border-black p-3">
      <h3 className="text-base font-bold">{mode === "signup" ? p("title") : p("yours")}</h3>
      <p className="text-sm">{p("help")}</p>
      {shown
        ? <img data-testid="photo-preview" src={shown} alt={preview ? p("preview") : p("yours")} className="w-24 h-24 rounded-full border border-black object-cover" />
        : mode === "manage" && <p className="text-sm" data-testid="photo-none">{p("none")}</p>}
      <input ref={filePick} data-testid="photo-file" type="file" accept="image/*" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ""; }} />
      <input ref={cameraPick} data-testid="photo-camera" type="file" accept="image/*" capture="user" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ""; }} />
      <div className="flex flex-wrap gap-2">
        <Btn secondary data-testid="photo-pick" disabled={busy} onClick={() => filePick.current?.click()}>{blob ? p("another") : p("pick")}</Btn>
        <Btn secondary data-testid="photo-take" disabled={busy} onClick={() => cameraPick.current?.click()}>{p("camera")}</Btn>
        {blob && <Btn data-testid="photo-use" disabled={busy} onClick={save}>{p("use")}</Btn>}
        {mode === "manage" && current && !blob && <Btn secondary data-testid="photo-remove" disabled={busy} onClick={remove}>{p("remove")}</Btn>}
        {mode === "signup" && <Btn secondary data-testid="photo-skip" disabled={busy} onClick={() => onDone?.()}>{p("skip")}</Btn>}
      </div>
      {msg && <p role="status" data-testid="photo-msg" className="text-sm font-bold">{msg}</p>}
      <ErrorNote msg={err} />
    </div>
  );
}

/** The signed-in page's collapsed "Profile photo" section: see the current photo, change it, or remove it. Handed to CivicHome by the main app only (the lite build leaves it out). */
export function ProfilePhotoSection() {
  const { lang } = useT();
  return (
    <details data-testid="photo-details" className="text-sm">
      <summary className="cursor-pointer min-h-[44px] inline-flex items-center font-bold underline">{(lang === "te" ? TE : EN).manage}</summary>
      <div className="mt-2 max-w-md"><ProfilePhotoPicker mode="manage" /></div>
    </details>
  );
}
