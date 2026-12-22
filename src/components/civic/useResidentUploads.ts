import { useEffect, useState } from "react";
import { fetchResidentUploads } from "../../api/geo";

/** Whether residents may attach files. null until the server has answered; false on any error, so a control never appears for a file that would be refused. */
export function useResidentUploads(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { let live = true; fetchResidentUploads().then((v) => { if (live) setOn(v); }).catch(() => { if (live) setOn(false); }); return () => { live = false; }; }, []);
  return on;
}
