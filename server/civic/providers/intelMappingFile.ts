/**
 * The vendor field mapping for the generic number-intelligence adapter as a CHECKED configuration file (S-173), instead of an unchecked JSON blob.
 * `checkIntelMapping` returns problems (never throws); `loadIntelMappingFile` throws with all the problems named, so a wrong file stops the start
 * (or the trial) instead of silently mapping everything to "unknown".
 *
 * A mapping file for a real vendor must be confirmed against that vendor's own documentation and sandbox by a person, who then sets
 * `confirmedAgainstVendorDocs` to true. Nothing here confirms it. The only file in the repository is the SIMULATOR one.
 */
import fs from "node:fs";
import type { GenericIntelMapping } from "./numberintelHttp";

const LINE_TYPES = ["mobile_prepaid", "mobile_postpaid", "voip", "landline", "unknown"];
const TOP = new Set(["label", "confirmedAgainstVendorDocs", "numberField", "requestIdField", "extraBody", "apiKeyHeader", "apiKeyPrefix", "response"]);
const RESP = ["lineType", "recycled", "portedRecently", "carrierCircle", "activationAgeDays", "activationConfidence"];
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
/** Constant request fields must not carry personal data or secrets. */
const FORBIDDEN_EXTRA = /phone|msisdn|number|mobile|name|email|key|token|secret|password|pin|otp|address|aadhaar/i;

export interface LoadedIntelMapping { mapping: GenericIntelMapping; label: string; confirmed: boolean }

export function checkIntelMapping(raw: unknown): string[] {
  const p: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["the mapping is not a JSON object"];
  const m = raw as Record<string, unknown>;
  for (const k of Object.keys(m)) if (!TOP.has(k)) p.push(`unknown field "${k}"`);
  if (m.label !== undefined && typeof m.label !== "string") p.push("label must be a string");
  if (m.confirmedAgainstVendorDocs !== undefined && typeof m.confirmedAgainstVendorDocs !== "boolean") p.push("confirmedAgainstVendorDocs must be true or false (absent means false: nobody has checked this file against the vendor's documentation)");
  if (m.numberField !== undefined && (typeof m.numberField !== "string" || !PATH.test(m.numberField))) p.push("numberField is not a plain field name");
  if (m.requestIdField !== undefined && m.requestIdField !== null && (typeof m.requestIdField !== "string" || !PATH.test(m.requestIdField))) p.push("requestIdField must be a plain field name or null");
  if (m.apiKeyHeader !== undefined && (typeof m.apiKeyHeader !== "string" || !HEADER.test(m.apiKeyHeader))) p.push("apiKeyHeader is not a valid header name");
  if (m.apiKeyPrefix !== undefined && (typeof m.apiKeyPrefix !== "string" || m.apiKeyPrefix.length > 20)) p.push("apiKeyPrefix must be a short string");
  if (m.extraBody !== undefined) {
    if (!m.extraBody || typeof m.extraBody !== "object" || Array.isArray(m.extraBody)) p.push("extraBody must be an object of constants");
    else for (const [k, v] of Object.entries(m.extraBody)) {
      if (FORBIDDEN_EXTRA.test(k)) p.push(`extraBody field "${k}" looks like personal data or a secret: constants only`);
      if (!["string", "number", "boolean"].includes(typeof v)) p.push(`extraBody field "${k}" must be a string, number or boolean`);
    }
  }
  const r = m.response;
  if (!r || typeof r !== "object" || Array.isArray(r)) p.push("response mapping is missing");
  else {
    const resp = r as Record<string, unknown>;
    for (const k of Object.keys(resp)) if (![...RESP, "lineTypeMap"].includes(k)) p.push(`unknown response field "${k}"`);
    if (typeof resp.lineType !== "string") p.push("response.lineType (where the vendor puts the line type) is required");
    for (const k of RESP) if (resp[k] !== undefined && (typeof resp[k] !== "string" || !PATH.test(resp[k] as string))) p.push(`response.${k} is not a dot path`);
    const map = resp.lineTypeMap;
    if (map === undefined) p.push("response.lineTypeMap is required: say which vendor value means which line type");
    else if (!map || typeof map !== "object" || Array.isArray(map)) p.push("response.lineTypeMap must be an object");
    else {
      const entries = Object.entries(map as Record<string, unknown>);
      if (entries.length === 0) p.push("response.lineTypeMap is empty");
      for (const [vendor, ours] of entries) if (typeof ours !== "string" || !LINE_TYPES.includes(ours)) p.push(`lineTypeMap "${vendor}" maps to "${String(ours)}", which is not one of ${LINE_TYPES.join(", ")}`);
      const keys = entries.map(([v]) => v.toLowerCase());
      if (new Set(keys).size !== keys.length) p.push("lineTypeMap has two vendor values that differ only in letter case");
    }
  }
  return p;
}

export function parseIntelMapping(raw: unknown): LoadedIntelMapping {
  const problems = checkIntelMapping(raw);
  if (problems.length) throw new Error(`number-intelligence mapping file is not valid: ${problems.join("; ")}`);
  const { label, confirmedAgainstVendorDocs, ...mapping } = raw as Record<string, unknown>;
  return { mapping: mapping as GenericIntelMapping, label: typeof label === "string" ? label : "", confirmed: confirmedAgainstVendorDocs === true };
}

export function loadIntelMappingFile(file: string): LoadedIntelMapping {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error("number-intelligence mapping file could not be read as JSON"); }
  return parseIntelMapping(raw);
}
