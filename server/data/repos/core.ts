import type { Db } from "../types";

/**
 * The request-time part of the identity core on the data layer (S-250): the session lookup behind `requireAuth`, the sliding refresh, the session
 * list and revoke calls, and the role reads behind `requireRole`. Same SQL on SQLite and MySQL.
 * Creating a session, granting or revoking a role, the audit chain and the erasure framework stay with the synchronous core until their callers move.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export interface SessionInfo { id: string; created_at: string; last_seen_at: string | null; expires_at: string; label: string | null }
export interface AuthRow { id: string; tier: string; exp: string; sid: string | null; created: string; seen: string | null }
/** The session row with the person's role names, as one request answers them (authSession). */
export interface AuthSession extends AuthRow { roles: string[] }

export interface OutboxRow { id: string; person_id: string; subjects: string; stores_done: number; audit_done: number }
export interface NewPerson { id: string; phone_hash: string | null; phone_enc: string | null; email_hash: string | null; email_enc: string | null; pin_salt: string | null; pin_hash: string | null; label: string | null; flags: string; created_at: string; eligible_from: string }

export class CoreStore {
  constructor(private db: Db) {}

  /** A new account, in the lowest trust tier. Phone and e-mail columns are keyed hashes and encrypted copies made by the caller. */
  async insertPerson(p: NewPerson): Promise<void> {
    await this.db.run("INSERT INTO persons (id, tier, phone_hash, phone_enc, email_hash, email_enc, pin_salt, pin_hash, label, flags, created_at, eligible_from) VALUES (?, 'T0', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [p.id, p.phone_hash, p.phone_enc, p.email_hash, p.email_enc, p.pin_salt, p.pin_hash, p.label, p.flags, p.created_at, p.eligible_from]);
  }
  /**
   * Sets a new PIN and clears the old lock counters. With `dropFlag`, that flag is also removed from the person's flags (read, filtered and written back
   * in code, so the same on SQLite and MySQL). Call inside a transaction when it goes with other writes.
   */
  async setPin(personId: string, salt: string, hash: string, dropFlag?: string): Promise<void> {
    await this.db.tx(async (t) => {
      if (dropFlag) {
        const row = await t.get<{ flags: string | null }>(t.forUpdate("SELECT flags FROM persons WHERE id = ? AND deleted_at IS NULL"), [personId]);
        if (row) {
          let list: unknown[] = [];
          try { const v = JSON.parse(row.flags || "[]"); if (Array.isArray(v)) list = v; } catch { /* a damaged value counts as empty */ }
          await t.run("UPDATE persons SET flags = ? WHERE id = ?", [JSON.stringify(list.filter((x) => x !== dropFlag)), personId]);
        }
      }
      await t.run("UPDATE persons SET pin_salt = ?, pin_hash = ? WHERE id = ? AND deleted_at IS NULL", [salt, hash, personId]);
    });
  }

  /** The live person with this id (a deleted person is never returned). */
  person(id: string): Promise<Row | undefined> { return this.db.get<Row>("SELECT * FROM persons WHERE id = ? AND deleted_at IS NULL", [id]); }
  /** The id of the live person with this label (the demo personas are found this way). */
  async idByLabel(label: string): Promise<string | undefined> { return (await this.db.get<{ id: string }>("SELECT id FROM persons WHERE label = ? AND deleted_at IS NULL", [label]))?.id; }
  /** Moves the account's creation (and its waiting-period end) into the past. Seeds and tests only. */
  async backdate(personId: string, createdIso: string, eligibleIso: string): Promise<void> { await this.db.run("UPDATE persons SET created_at = ?, eligible_from = ? WHERE id = ?", [createdIso, eligibleIso, personId]); }
  /** Live people on one phone hash, oldest first. */
  onPhoneHash(hash: string): Promise<Row[]> { return this.db.all<Row>("SELECT * FROM persons WHERE phone_hash = ? AND deleted_at IS NULL ORDER BY created_at", [hash]); }
  /** Live people on any of several phone hashes (the key versions active during a rotation), oldest first. */
  onPhoneHashes(hashes: string[]): Promise<Row[]> {
    return this.db.all<Row>("SELECT * FROM persons WHERE phone_hash IN (" + hashes.map(() => "?").join(",") + ") AND deleted_at IS NULL ORDER BY created_at", hashes);
  }
  /** Live people on any of several e-mail hashes. */
  onEmailHashes(hashes: string[]): Promise<Row[]> {
    return this.db.all<Row>("SELECT * FROM persons WHERE email_hash IN (" + hashes.map(() => "?").join(",") + ") AND deleted_at IS NULL", hashes);
  }
  /** Moves people to the current phone key version (and the matching encrypted copy). */
  async rehashPhone(ids: string[], hash: string, enc: string): Promise<void> {
    for (const id of ids) await this.db.run("UPDATE persons SET phone_hash = ?, phone_enc = ? WHERE id = ?", [hash, enc, id]);
  }
  /** Moves one person to the current e-mail key version. */
  async rehashEmail(id: string, hash: string, enc: string): Promise<void> { await this.db.run("UPDATE persons SET email_hash = ?, email_enc = ? WHERE id = ?", [hash, enc, id]); }

  /** Account erasure: every role of the person goes. */
  async eraseRoles(personId: string): Promise<void> { await this.db.run("DELETE FROM roles WHERE person_id = ?", [personId]); }
  /** Account erasure, last step: consents and sessions go and the person row is wiped (the account stays as an empty, deleted row). */
  async erasePerson(personId: string, nowIso: string): Promise<void> {
    await this.db.run("DELETE FROM consents WHERE person_id = ?", [personId]);
    await this.db.run("DELETE FROM sessions WHERE person_id = ?", [personId]);
    await this.db.run(
      `UPDATE persons SET phone_hash = NULL, phone_enc = NULL, email_hash = NULL, email_enc = NULL, pin_salt = NULL, pin_hash = NULL, label = NULL, residence_enc = NULL,
         residence_unit = NULL, residence_declared_at = NULL, flags = '[]', tier = 'T0', role = 'resident', org = NULL, last_active_at = NULL, deleted_at = ? WHERE id = ?`, [nowIso, personId]);
  }
  /** Queues the cross-store part of an erasure (the pseudonyms to unlink in other stores, then the audit redaction). */
  async enqueueErasure(id: string, personId: string, subjectsJson: string, atIso: string): Promise<void> {
    await this.db.run("INSERT INTO erasure_outbox (id, person_id, subjects, created_at) VALUES (?,?,?,?)", [id, personId, subjectsJson, atIso]);
  }

  /** The erasure outbox, oldest first (one row with `only`). */
  async pendingErasures(only?: string): Promise<OutboxRow[]> {
    const cols = "SELECT id, person_id, subjects, stores_done, audit_done FROM erasure_outbox";
    const rows = only ? await this.db.all<Row>(cols + " WHERE id = ?", [only]) : await this.db.all<Row>(cols + " ORDER BY created_at LIMIT 200");
    return rows.map((r) => ({ id: r.id, person_id: r.person_id, subjects: r.subjects, stores_done: Number(r.stores_done), audit_done: Number(r.audit_done) }));
  }
  async markErasureStoresDone(id: string): Promise<void> { await this.db.run("UPDATE erasure_outbox SET stores_done = 1 WHERE id = ?", [id]); }
  async markErasureAuditDone(id: string): Promise<void> { await this.db.run("UPDATE erasure_outbox SET audit_done = 1 WHERE id = ?", [id]); }
  async finishErasure(id: string): Promise<void> { await this.db.run("DELETE FROM erasure_outbox WHERE id = ?", [id]); }
  async failErasure(id: string, error: string): Promise<void> { await this.db.run("UPDATE erasure_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?", [error.slice(0, 200), id]); }
  async erasureCount(): Promise<number> { return Number((await this.db.get<{ c: number | string }>("SELECT COUNT(*) AS c FROM erasure_outbox"))!.c); }

  /** Retention: removes sessions past their expiry; returns how many. */
  async purgeSessions(nowIso: string): Promise<number> { return Number((await this.db.run("DELETE FROM sessions WHERE expires_at < ?", [nowIso])).changes); }
  /**
   * Retention: live accounts that still hold an encrypted phone copy or residence data, with the dates the retention anchor is made from
   * (creation, last activity, residence declaration and the latest close date of a survey the person responded to).
   */
  async retentionCandidates(): Promise<{ id: string; created_at: string; last_active_at: string | null; res_at: string | null; has_phone: boolean; has_res: boolean; closed_at: string | null }[]> {
    const rows = await this.db.all<Row>(
      `SELECT p.id AS id, p.created_at AS created_at, p.last_active_at AS last_active_at, p.residence_declared_at AS res_at,
              (p.phone_enc IS NOT NULL) AS has_phone, (p.residence_enc IS NOT NULL) AS has_res,
              (SELECT MAX(c.closed_at) FROM has_responded h JOIN survey_closures c ON c.survey_id = h.survey_id WHERE h.person_id = p.id) AS closed_at
         FROM persons p WHERE p.deleted_at IS NULL AND (p.phone_enc IS NOT NULL OR p.residence_enc IS NOT NULL)`);
    return rows.map((r) => ({ id: r.id, created_at: r.created_at, last_active_at: r.last_active_at, res_at: r.res_at, has_phone: Number(r.has_phone) === 1, has_res: Number(r.has_res) === 1, closed_at: r.closed_at }));
  }
  /** Retention: clears the declared residence. Returns how many rows changed (0 or 1). */
  async clearResidence(personId: string): Promise<number> { return Number((await this.db.run("UPDATE persons SET residence_enc = NULL, residence_unit = NULL WHERE id = ?", [personId])).changes); }
  /** Retention: clears the encrypted phone copy and records when; the keyed phone hash stays so sign-in keeps working. */
  async clearPhoneCopy(personId: string, atIso: string): Promise<number> { return Number((await this.db.run("UPDATE persons SET phone_enc = NULL, phone_purged_at = ? WHERE id = ?", [atIso, personId])).changes); }

  /** A declared residence (encrypted by the caller) puts the person in T1; call inside a transaction with what depends on it. */
  async declareResidence(personId: string, residenceEnc: string, unit: string | null, atIso: string): Promise<void> {
    await this.db.run("UPDATE persons SET residence_enc = ?, residence_unit = ?, residence_declared_at = ?, tier = 'T1' WHERE id = ?", [residenceEnc, unit, atIso, personId]);
  }
  /** Adds a phone to an account that has none (the e-mail upgrade path). False when it already had one. */
  async addPhone(personId: string, hash: string, enc: string, flagsJson: string): Promise<boolean> {
    return Number((await this.db.run("UPDATE persons SET phone_hash = ?, phone_enc = ?, flags = ? WHERE id = ? AND phone_hash IS NULL", [hash, enc, flagsJson, personId])).changes) > 0;
  }
  /** Reads the person with a row lock; call inside a transaction. */
  lockPerson(id: string): Promise<Row | undefined> { return this.db.get<Row>(this.db.forUpdate("SELECT * FROM persons WHERE id = ? AND deleted_at IS NULL"), [id]); }
  async raiseToT2(personId: string): Promise<void> { await this.db.run("UPDATE persons SET tier = 'T2' WHERE id = ?", [personId]); }

  /** The issues module's officer_role claim rows for a person (kept in the identity store; read for scope grants). */
  legacyOfficerClaim(personId: string, role: string): Promise<{ department: string | null; jurisdiction_lgd: string | null } | undefined> {
    return this.db.get("SELECT department, jurisdiction_lgd FROM officer_role WHERE person_id = ? AND role = ?", [personId, role]);
  }

  /** Marks recent activity (anchors the retention window). */
  async touchActive(personId: string, atIso: string): Promise<void> { await this.db.run("UPDATE persons SET last_active_at = ? WHERE id = ?", [atIso, personId]); }
  /** A versioned consent of a person (purpose such as signup, household_invite, minor_dependent). */
  async addConsent(id: string, personId: string, purpose: string, version: string, tsIso: string): Promise<void> {
    await this.db.run("INSERT INTO consents (id, person_id, purpose, version, ts) VALUES (?,?,?,?,?)", [id, personId, purpose, version, tsIso]);
  }

  /** A new session. Only the keyed hash of the token is stored; the public id is separate and safe to show. */
  async addSession(s: { tokenHash: string; personId: string; createdIso: string; expiresIso: string; id: string; label: string | null }): Promise<void> {
    await this.db.run("INSERT INTO sessions (token_hash, person_id, created_at, expires_at, id, last_seen_at, label) VALUES (?,?,?,?,?,?,?)",
      [s.tokenHash, s.personId, s.createdIso, s.expiresIso, s.id, s.createdIso, s.label]);
  }

  /** The live person behind a session token hash (deleted people never match); the caller checks the expiry. */
  authRow(tokenHash: string): Promise<AuthRow | undefined> {
    return this.db.get<AuthRow>(
      `SELECT p.id AS id, p.tier AS tier, s.expires_at AS exp, s.id AS sid, s.created_at AS created, s.last_seen_at AS seen
         FROM sessions s JOIN persons p ON p.id = s.person_id
        WHERE s.token_hash = ? AND p.deleted_at IS NULL`, [tokenHash]);
  }
  /**
   * authRow and roleNames in one round trip (S-271). Every signed-in request starts with this check, and under a burst two queries per request kept
   * the identity pool waiting: the server was idle while requests queued for a connection. Same answer as the two calls: role names once each in
   * order, and the volunteer flag on the person row counts as a volunteer grant.
   */
  async authSession(tokenHash: string): Promise<AuthSession | undefined> {
    const row = await this.db.get<AuthRow & { prole: string | null; rolelist: string | null }>(
      `SELECT p.id AS id, p.tier AS tier, s.expires_at AS exp, s.id AS sid, s.created_at AS created, s.last_seen_at AS seen, p.role AS prole,
              (SELECT GROUP_CONCAT(DISTINCT r.role) FROM roles r WHERE r.person_id = p.id) AS rolelist
         FROM sessions s JOIN persons p ON p.id = s.person_id
        WHERE s.token_hash = ? AND p.deleted_at IS NULL`, [tokenHash]);
    if (!row) return undefined;
    const { prole, rolelist, ...auth } = row;
    const roles = rolelist ? [...new Set(rolelist.split(","))].sort() : [];
    if (!roles.includes("volunteer") && prole === "volunteer") roles.push("volunteer");
    return { ...auth, roles };
  }
  /** Slides the session: marks it seen and pushes the expiry out, never pulling it in. */
  async touch(tokenHash: string, seenIso: string, expiresIso: string): Promise<void> {
    await this.db.run("UPDATE sessions SET last_seen_at = ?, expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END WHERE token_hash = ?", [seenIso, expiresIso, expiresIso, tokenHash]);
  }
  /** Live sessions of a person, newest first (never the token or its hash). */
  list(personId: string, nowIso: string): Promise<SessionInfo[]> {
    return this.db.all<SessionInfo>("SELECT id, created_at, last_seen_at, expires_at, label FROM sessions WHERE person_id = ? AND expires_at > ? ORDER BY created_at DESC", [personId, nowIso]);
  }
  async revokeAll(personId: string): Promise<void> { await this.db.run("DELETE FROM sessions WHERE person_id = ?", [personId]); }
  /** True when it was this person's session (one person cannot end another's). */
  async revokeOne(personId: string, sessionId: string): Promise<boolean> { return Number((await this.db.run("DELETE FROM sessions WHERE person_id = ? AND id = ?", [personId, sessionId])).changes) > 0; }

  private async volunteerFlag(personId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM persons WHERE id = ? AND role = 'volunteer' AND deleted_at IS NULL", [personId])); }
  /** Role names of a person, each once, with the volunteer flag on the person row counted as a volunteer grant. */
  async roleNames(personId: string): Promise<string[]> {
    const rows = await this.db.all<{ role: string }>("SELECT DISTINCT role FROM roles WHERE person_id = ? ORDER BY role", [personId]);
    const out = rows.map((r) => r.role);
    if (!out.includes("volunteer") && await this.volunteerFlag(personId)) out.push("volunteer");
    return out;
  }
  /** Does a live person hold this role? With a scope, an unscoped grant or an exact-scope grant qualifies; "volunteer" also honours the flag on the person row. */
  async holds(personId: string, role: string, jurisdiction?: string | null): Promise<boolean> {
    const rows = await this.db.all<{ j: string }>("SELECT r.jurisdiction AS j FROM roles r JOIN persons p ON p.id = r.person_id WHERE r.person_id = ? AND r.role = ? AND p.deleted_at IS NULL", [personId, role]);
    if (rows.length === 0) return role === "volunteer" && await this.volunteerFlag(personId);
    if (jurisdiction == null || jurisdiction === "") return true;
    return rows.some((r) => r.j === "" || r.j === jurisdiction);
  }
  /** Grants of a person with scope, department and who granted them when, in role then scope order. */
  async grants(personId: string): Promise<{ role: string; jurisdiction: string; department: string; granted_by: string; granted_at: string }[]> {
    return this.db.all("SELECT role, jurisdiction, department, granted_by, granted_at FROM roles WHERE person_id = ? ORDER BY role, jurisdiction", [personId]);
  }
  async personLive(personId: string): Promise<boolean> { return !!(await this.db.get("SELECT 1 AS x FROM persons WHERE id = ? AND deleted_at IS NULL", [personId])); }
  /** Grants a role at a scope (a repeat of the same role and scope replaces its department, granter and time). The volunteer role also flags the person row. */
  async grant(personId: string, role: string, jurisdiction: string, department: string, grantedBy: string, atIso: string): Promise<void> {
    await this.db.upsert("roles", { person_id: personId, role, jurisdiction, department, granted_by: grantedBy, granted_at: atIso }, ["person_id", "role", "jurisdiction"], ["department", "granted_by", "granted_at"]);
    if (role === "volunteer") await this.db.run("UPDATE persons SET role = 'volunteer' WHERE id = ?", [personId]);
  }
  /** Flags a live person as a volunteer, with an optional organisation id for independence checks. */
  async setVolunteer(personId: string, org: string | null): Promise<void> { await this.db.run("UPDATE persons SET role = 'volunteer', org = ? WHERE id = ? AND deleted_at IS NULL", [org, personId]); }
  /** Revokes a role at every scope; revoking volunteer clears the flag. */
  async revoke(personId: string, role: string): Promise<void> {
    await this.db.run("DELETE FROM roles WHERE person_id = ? AND role = ?", [personId, role]);
    if (role === "volunteer") await this.db.run("UPDATE persons SET role = 'resident' WHERE id = ? AND role = 'volunteer'", [personId]);
  }
  /** How many different people hold the admin role. Inside a transaction the admin rows stay locked, so two revocations cannot both count two. */
  async adminCount(): Promise<number> { return new Set((await this.db.all<{ person_id: string }>(this.db.forUpdate("SELECT person_id FROM roles WHERE role = 'admin'"))).map((r) => r.person_id)).size; }

  /** Does a live person hold any of these roles (any scope)? */
  async holdsAny(personId: string, roles: string[]): Promise<boolean> {
    if (roles.length === 0) return false;
    const marks = roles.map(() => "?").join(",");
    const hit = await this.db.get("SELECT 1 AS x FROM roles r JOIN persons p ON p.id = r.person_id WHERE r.person_id = ? AND p.deleted_at IS NULL AND r.role IN (" + marks + ")", [personId, ...roles]);
    return !!hit || (roles.includes("volunteer") && await this.volunteerFlag(personId));
  }
}
