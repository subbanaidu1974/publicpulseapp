import type { Db } from "../types";

/** The local officer/moderator claim table of the issues module (S-251). It is keyed to persons, so it lives in the IDENTITY store. */
export interface OfficerRoleRow { person_id: string; role: string; department: string | null; jurisdiction_lgd: string | null; label: string }

export class OfficerRoles {
  constructor(private db: Db) {}
  get(personId: string, role: string): Promise<OfficerRoleRow | undefined> { return this.db.get<OfficerRoleRow>("SELECT * FROM officer_role WHERE person_id = ? AND role = ?", [personId, role]); }
  async put(r: OfficerRoleRow): Promise<void> { await this.db.upsert("officer_role", { ...r }, ["person_id", "role"]); }
  async erase(personId: string): Promise<void> { await this.db.run("DELETE FROM officer_role WHERE person_id = ?", [personId]); }
}
