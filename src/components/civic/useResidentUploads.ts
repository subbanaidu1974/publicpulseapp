import { useEffect, useState } from "react";
import { fetchResidentUploads } from "../../api/geo";

/** Whether residents may attach files. False while loading and on any error, so a control never appears for a file that would be refused. */
export function useResidentUploads(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => { let live = true; fetchResidentUploads().then((v) => { if (live) setOn(v); }).catch(() => {}); return () => { live = false; }; }, []);
  return on;
}
