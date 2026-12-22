// Owner decision 2026-12-22: files that residents upload (issue photos, voice notes, profile photos, candidate photo submissions, phone
// recordings) are NOT kept. Storing them again needs RESIDENT_UPLOADS_ENABLED=1. Files stored earlier stay readable and removable.
// Not covered, because staff or officer applicants send them: the officer verification letter and consultation audio.
export const residentUploadsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => (env.RESIDENT_UPLOADS_ENABLED ?? "").trim() === "1";
export const UPLOADS_OFF_MESSAGE = "uploads are switched off; files are not stored";
