import path from 'node:path';

export interface ServerFiles { civicDb: string; lexicon: string; countdayDir: string }

/**
 * The environment of a test web server. One definition for the shared server (playwright.config.ts) and for the specs that start their own
 * (e2e/own-server.ts), so the two cannot drift apart.
 */
export function serverEnv(port: number, files: ServerFiles, built: boolean): Record<string, string> {
  const url = `http://localhost:${port}`;
  return {
    PORT: String(port), PANCHAYAT_UNITS_DIR: path.resolve('e2e/fixtures/panchayat'), NOTIFY_WEBAUTHN_ORIGINS: url, ...(built ? { SERVE_BUILT: '1' } : {}),
    CIVIC_EXPOSE_DEV_OTP: '1', CIVIC_EXPOSE_DEV_MAIL: '1', CIVIC_OFFICER_APPLY_PER_IP_HOUR: '100000', CIVIC_E2E_SEED: '1', CIVIC_DEMO_PERSONAS: '1', RESIDENT_UPLOADS_ENABLED: '1',
    CIVIC_DEMO_NEWS: '0', CIVIC_PREVIEW_SOURCES: '0', MEDIA_VIDEO_HOSTS: 'media.example.org',
    CIVIC_FEED_ALLOW_LOCAL: '1', // the specs' stand-in feed servers are on 127.0.0.1; never set on a deployed server
    ASSISTED_ENABLED: '1', ASSISTED_SUNSET_DATE: '2999-12-31', ASSISTED_RATE_PER_MIN: '1000', ASSISTED_PAIR_DAILY_CAP: '1000', ASSISTED_VILLAGE_DAILY_CAP: '10000',
    DISABLE_HMR: 'true', CIVIC_OTP_IP_LIMIT: '1000', CIVIC_OTP_NET_LIMIT: '1000',
    SURVEY_MIN_CELL: '2', SURVEY_ROUND_TO: '1', SURVEY_PUBLISH_DELAY_HOURS: '0', SURVEY_MIN_OPTION_COUNT: '1', SURVEY_MIN_OPTION_SHARE: '0',
    CIVIC_EXPORT_MAX_ROWS: '2', CIVIC_EXPORT_PER_HOUR: '100000', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_SEC: '100000',
    CIVIC_LEXICON_FILE: files.lexicon, CIVIC_DB: files.civicDb, COUNTDAY_DIR: files.countdayDir,
  };
}
