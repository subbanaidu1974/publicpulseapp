import type { Db } from "../types";

/**
 * Personal document vault (identity store). The phone encrypts before it sends: these tables hold ciphertext, and the vault key wrapped with a
 * recovery code that never reaches the server. Nothing here can be decrypted by the server or by anyone who reads the database.
 * Same SQL on SQLite and MySQL 8.4.
 */
export class VaultStore {
  constructor(private db: Db) {}
  async wrappedKey(personId: string): Promise<string | undefined> {
    return (await this.db.get<{ wrapped: string }>("SELECT wrapped FROM vault_keys WHERE person_id = ?", [personId]))?.wrapped;
  }
  /** Replaces the wrapped key. Documents sealed with another key are useless afterwards, so the caller removes them first. */
  async putKey(personId: string, wrapped: string, at: string): Promise<void> {
    await this.db.run("DELETE FROM vault_keys WHERE person_id = ?", [personId]);
    await this.db.run("INSERT INTO vault_keys (person_id, wrapped, created_at) VALUES (?,?,?)", [personId, wrapped, at]);
  }
  async list(personId: string): Promise<{ kind: string; bytes: number; updated_at: string }[]> {
    return (await this.db.all<{ kind: string; bytes: number; updated_at: string }>("SELECT kind, bytes, updated_at FROM vault_docs WHERE person_id = ? ORDER BY kind", [personId]))
      .map((r) => ({ kind: r.kind, bytes: Number(r.bytes), updated_at: r.updated_at }));
  }
  async doc(personId: string, kind: string): Promise<string | undefined> {
    return (await this.db.get<{ data: string }>("SELECT data FROM vault_docs WHERE person_id = ? AND kind = ?", [personId, kind]))?.data;
  }
  async putDoc(personId: string, kind: string, data: string, bytes: number, at: string): Promise<void> {
    await this.removeDoc(personId, kind);
    await this.db.run("INSERT INTO vault_docs (person_id, kind, data, bytes, updated_at) VALUES (?,?,?,?,?)", [personId, kind, data, bytes, at]);
  }
  async removeDoc(personId: string, kind: string): Promise<boolean> {
    return (await this.db.run("DELETE FROM vault_docs WHERE person_id = ? AND kind = ?", [personId, kind])).changes > 0;
  }
  async erasePerson(personId: string): Promise<void> {
    await this.db.run("DELETE FROM vault_docs WHERE person_id = ?", [personId]);
    await this.db.run("DELETE FROM vault_keys WHERE person_id = ?", [personId]);
  }
}
