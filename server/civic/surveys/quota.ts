/**
 * Equal-access creation quotas (DESIGN_2028 3.3, decision A2). Counted when a survey is first SUBMITTED to review, over a rolling
 * window, per organisation key: every party has the same limit under the same rule, so one party at its limit never affects another.
 */
import type { Db } from "../../data";
import { SurveyRegistryStore } from "../../data/repos/surveyRegistry";
import { sdb } from "./db";
import { surveyPolicy } from "./types";
import type { OrgKind, TopicClass } from "./types";

export interface QuotaStatus { allowed: boolean; limit: number | null; used: number; remaining: number | null; resets_at: string | null; key: string; quota_class: string; reason?: string }

export const quotaClassOf = (topic: TopicClass): string => surveyPolicy().quota.count_as[topic] ?? topic;

export function quotaKey(kind: OrgKind, orgCode: string | null, department: string | null, creatorPseudonym: string): string {
  const per = surveyPolicy().quota.kinds[kind]?.per ?? "creator";
  if (per === "org_code") return (orgCode ?? "").toUpperCase();
  if (per === "department") return (department ?? "").toLowerCase();
  return creatorPseudonym;
}

/** Where an organisation stands: `db` is the survey store handle, or the open transaction when the count must hold a lock (see lockInTx). */
export async function quotaStatus(kind: OrgKind, key: string, topic: TopicClass, now: Date, db: Db = sdb()): Promise<QuotaStatus> {
  const p = surveyPolicy();
  const rule = p.quota.kinds[kind];
  const cls = quotaClassOf(topic);
  const base = { key, quota_class: cls, used: 0, remaining: null as number | null, resets_at: null as string | null, limit: null as number | null };
  if (!rule || !rule.allowed.includes(topic)) return { ...base, allowed: false, reason: "topic_not_allowed_for_org" };
  const has = (k: string) => Object.prototype.hasOwnProperty.call(rule.limits, k);
  const useTotal = !has(cls) && has("*");
  const limit = has(cls) ? rule.limits[cls] : has("*") ? rule.limits["*"] : null;
  if (limit === null || limit === undefined) return { ...base, allowed: true };
  const since = new Date(now.getTime() - p.quota.window_days * 86_400_000).toISOString();
  const rows = await new SurveyRegistryStore(db).quotaEvents(kind, key, useTotal ? null : cls, since);
  const used = rows.length;
  const resets = rows.length ? new Date(new Date(rows[0]).getTime() + p.quota.window_days * 86_400_000).toISOString() : null;
  return { ...base, limit, used, remaining: Math.max(0, limit - used), resets_at: used >= limit ? resets : null, allowed: used < limit };
}

/** Record the consumption (idempotent per survey: a survey returned to draft and resubmitted is not counted twice). */
export async function consumeQuota(surveyId: string, kind: OrgKind, key: string, topic: TopicClass, now: Date, db: Db = sdb()): Promise<void> {
  await new SurveyRegistryStore(db).consumeQuota(surveyId, kind, key, quotaClassOf(topic), now.toISOString());
}

export const hasConsumed = (surveyId: string, db: Db = sdb()): Promise<boolean> => new SurveyRegistryStore(db).hasConsumed(surveyId);
