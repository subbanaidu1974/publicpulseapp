/**
 * Personal document vault, mounted at /api/v1/civic/vault. A signed-in person keeps one encrypted copy of each of their own identity documents.
 *
 *  GET    /                  {wrapped_key, docs:[{kind, bytes, updated_at}]}
 *  PUT    /key               {wrapped_key}   set once; 409 while another key still has documents
 *  PUT    /docs/:kind        {data}          base64 of the ciphertext the phone made
 *  GET    /docs/:kind        {data}
 *  DELETE /docs/:kind
 *  DELETE /                  removes the key and every document
 *
 * END TO END: the phone encrypts before sending and the server never receives the vault key, the recovery code or the vault PIN, so nobody who
 * runs or reads the server can open a document. That also means the content cannot be scanned or checked here. It is served to its owner only.
 * Every route answers 404 unless VAULT_ENABLED=1. Rows are erased with the account.
 */
import express, { Router, type RequestHandler } from "express";
import { auditAsync, registerErasureHookAsync, registerMigration, requireAuth } from "../core";
import { identityDb } from "../core/asyncBridge";
import { asyncRoute } from "../../data/http";
import { VaultStore } from "../../data/repos/vault";

export const VAULT_KINDS = ["aadhaar", "pan", "passport", "driving_licence", "voter_id", "ayushman"] as const;
/** Largest ciphertext of one document. */
export const VAULT_MAX_BYTES = 4 * 1024 * 1024;
const BODY_LIMIT = "6mb"; // base64 of VAULT_MAX_BYTES plus the JSON around it

export const vaultEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => (env.VAULT_ENABLED ?? "").trim() === "1";

registerMigration("vault_001_tables", `
CREATE TABLE vault_keys (
  person_id TEXT PRIMARY KEY,
  wrapped TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE vault_docs (
  person_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (person_id, kind)
);
`);
const st = (): VaultStore => new VaultStore(identityDb());
registerErasureHookAsync("vault", (personId, db) => new VaultStore(db).erasePerson(personId));

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Decoded length of a well-formed base64 string, else -1. */
const b64Bytes = (s: unknown): number => (typeof s === "string" && s.length % 4 === 0 && B64.test(s) ? Buffer.byteLength(s, "base64") : -1);

const kindOk: RequestHandler = (req, res, next) => {
  if ((VAULT_KINDS as readonly string[]).includes(req.params.kind)) return next();
  res.status(404).json({ error: "unknown document type" });
};

export const vaultRouter = Router();
vaultRouter.use((_req, res, next) => {
  if (!vaultEnabled()) return void res.status(404).json({ error: "not found" });
  res.setHeader("Cache-Control", "private, no-store");
  next();
});
// The session is checked before any body is read, so a stranger cannot make the server buffer megabytes.
const json = express.json({ limit: BODY_LIMIT });

vaultRouter.get("/", requireAuth, asyncRoute(async (req, res) => {
  const me = req.person!.id;
  res.json({ wrapped_key: (await st().wrappedKey(me)) ?? null, docs: await st().list(me) });
}));

vaultRouter.put("/key", requireAuth, json, asyncRoute(async (req, res) => {
  const me = req.person!.id, wrapped = req.body?.wrapped_key;
  const n = b64Bytes(wrapped);
  if (n < 32 || n > 128) return void res.status(400).json({ error: "invalid key" });
  const old = await st().wrappedKey(me);
  if (old && old !== wrapped && (await st().list(me)).length) return void res.status(409).json({ error: "a vault with documents already exists", code: "vault_exists" });
  await st().putKey(me, wrapped, new Date().toISOString());
  await auditAsync(me, "vault.key.set", "vault", {});
  res.json({ ok: true });
}));

vaultRouter.put("/docs/:kind", requireAuth, kindOk, json, asyncRoute(async (req, res) => {
  const me = req.person!.id, data = req.body?.data;
  const bytes = b64Bytes(data);
  if (bytes < 29) return void res.status(400).json({ error: "invalid document" }); // version + nonce + tag is the least a sealed file can be
  if (bytes > VAULT_MAX_BYTES) return void res.status(413).json({ error: "document too large", code: "too_large" });
  if (!(await st().wrappedKey(me))) return void res.status(409).json({ error: "set up the vault first", code: "no_vault" });
  await st().putDoc(me, req.params.kind, data, bytes, new Date().toISOString());
  await auditAsync(me, "vault.doc.put", "vault", {});
  res.json({ ok: true, bytes });
}));

vaultRouter.get("/docs/:kind", requireAuth, kindOk, asyncRoute(async (req, res) => {
  const data = await st().doc(req.person!.id, req.params.kind);
  if (!data) return void res.status(404).json({ error: "no document" });
  res.json({ data });
}));

vaultRouter.delete("/docs/:kind", requireAuth, kindOk, asyncRoute(async (req, res) => {
  const had = await st().removeDoc(req.person!.id, req.params.kind);
  if (had) await auditAsync(req.person!.id, "vault.doc.remove", "vault", {});
  res.json({ ok: true, removed: had });
}));

vaultRouter.delete("/", requireAuth, asyncRoute(async (req, res) => {
  await st().erasePerson(req.person!.id);
  await auditAsync(req.person!.id, "vault.erase", "vault", {});
  res.json({ ok: true });
}));
