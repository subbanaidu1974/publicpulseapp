import type { Db } from "../types";

/**
 * The one geography read the survey scope check makes that the shared geography repository does not offer (S-252): the villages under a
 * mandal, over the ISSUES store handle (admin_unit lives there). Read only.
 */
export class SurveyScopeStore {
  constructor(private db: Db) {}
  async villagesOf(mandal: string): Promise<string[]> {
    return (await this.db.all<{ lgd_code: string }>("SELECT DISTINCT lgd_code FROM admin_unit WHERE parent_lgd = ? AND level = 'village'", [mandal])).map((r) => r.lgd_code);
  }
}
