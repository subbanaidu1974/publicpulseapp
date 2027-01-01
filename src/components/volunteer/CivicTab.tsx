/**
 * The Civic tab of the full site: volunteers get their own screen, everyone else the usual one.
 * The switch lives here, outside CivicHome, so the small lite bundle does not carry any of it.
 */
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { civicIdentityApi, tokenStore, type MePerson } from "../../api/civic";
import CivicHome from "../civic/CivicHome";
import VolunteerHome from "./VolunteerHome";

/** A household invitation or activation link is handled by the usual screen, whoever is signed in. */
const hasDeepLink = (): boolean => { try { const p = new URLSearchParams(window.location.search); return p.has("invite") || p.has("activate"); } catch { return false; } };

export default function CivicTab(props: ComponentProps<typeof CivicHome> & { photoSection?: ReactNode }) {
  const [me, setMe] = useState<MePerson | null>(null);
  const [token, setToken] = useState<string | null>(() => tokenStore.get());
  useEffect(() => {
    const on = () => setToken(tokenStore.get());
    window.addEventListener("pp-session", on);
    return () => window.removeEventListener("pp-session", on);
  }, []);
  useEffect(() => {
    setMe(null);
    if (!token) return;
    let live = true;
    civicIdentityApi.me().then((m) => { if (live) setMe(m); }).catch(() => { /* the usual screen explains */ });
    return () => { live = false; };
  }, [token]);

  if (token && me?.role === "volunteer" && !hasDeepLink()) return <div key={token}><VolunteerHome token={token} initial={me} photoSection={props.photoSection} /></div>;
  return <CivicHome {...props} />;
}
