/**
 * The personal document vault in this browser (same rules as the phone app's Personal tab).
 * A random AES-256-GCM key seals every document. That key is kept sealed twice: by the PIN, and by a key this browser
 * will not export. Only sealed bytes are written to IndexedDB, and nothing is ever sent to the server.
 */
export const KINDS = ["aadhaar", "pan", "passport", "driving_licence", "voter_id", "ayushman"] as const;
export type Kind = (typeof KINDS)[number];
export const MAX_PAGES = 2;
export const WIPE_AT = 10;
const FREE_TRIES = 5;
const ROUNDS = 600_000; // PBKDF2-SHA256, slow on purpose

type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
type Meta = { salt: Uint8Array<ArrayBuffer>; device: CryptoKey; byPin: Sealed; failed: number; until: number; skip?: boolean };

const utf8 = (s: string) => new TextEncoder().encode(s);
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const supported = (): boolean => typeof indexedDB !== "undefined" && !!globalThis.crypto?.subtle;

function idb<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("pp-vault", 1);
    open.onupgradeneeded = () => { open.result.createObjectStore("kv"); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("kv", mode);
      const req = work(tx.objectStore("kv"));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}
const read = <T>(k: string) => idb<T | undefined>("readonly", (s) => s.get(k) as IDBRequest<T | undefined>);
const write = (k: string, v: unknown) => idb("readwrite", (s) => s.put(v, k));
const drop = (k: string) => idb("readwrite", (s) => s.delete(k));

/** Each account on this browser has its own vault; `who` is the signed-in person's id. */
const metaKey = (who: string) => `${who}:meta`;
const docKey = (who: string, kind: Kind) => `${who}:doc:${kind}`;

async function seal(key: CryptoKey, plain: BufferSource, label: string): Promise<Sealed> {
  const iv = random(12);
  return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(label) }, key, plain) };
}
const unseal = (key: CryptoKey, s: Sealed, label: string) => crypto.subtle.decrypt({ name: "AES-GCM", iv: s.iv, additionalData: utf8(label) }, key, s.data);
const aesKey = (raw: BufferSource) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

async function pinKey(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8(pin), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ROUNDS }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Six digits that are not all alike or a simple run. */
export function weakPin(pin: string): boolean {
  if (!/^\d{6}$/.test(pin)) return true;
  const steps = [...pin].slice(1).map((c, i) => Number(c) - Number(pin[i]));
  return [0, 1, -1].some((d) => steps.every((x) => x === d));
}

export const exists = async (who: string) => !!(await read<Meta>(metaKey(who)));

/** TEMPORARY, with the Skip PIN button: true when this vault's owner chose a PIN, so the shortcut must not try it. */
export const hasOwnPin = async (who: string) => { const m = await read<Meta>(metaKey(who)); return !!m && !m.skip; };

export async function create(who: string, pin: string, skip = false): Promise<CryptoKey> {
  if (weakPin(pin)) throw new Error("weak pin");
  await wipe(who);
  const raw = random(32);
  const salt = random(16);
  const device = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const inner = await seal(await pinKey(pin, salt), raw, "key:pin");
  const both = new Uint8Array(12 + inner.data.byteLength);
  both.set(inner.iv);
  both.set(new Uint8Array(inner.data), 12);
  await write(metaKey(who), { salt, device, byPin: await seal(device, both, "key:device"), failed: 0, until: 0, skip } satisfies Meta);
  const key = await aesKey(raw);
  raw.fill(0);
  return key;
}

export type Unlocked = { key: CryptoKey } | { wait: number } | { wrong: number } | { wiped: true };

/** `wrong` is how many tries are left before the vault is erased; `wait` is milliseconds. */
export async function unlock(who: string, pin: string, now = Date.now()): Promise<Unlocked> {
  const m = await read<Meta>(metaKey(who));
  if (!m) return { wiped: true };
  if (now < m.until) return { wait: m.until - now };
  // Count the try before checking it, so closing the page mid-check does not give a free guess.
  const failed = m.failed + 1;
  const delay = failed >= FREE_TRIES ? 30_000 * 2 ** (failed - FREE_TRIES) : 0;
  await write(metaKey(who), { ...m, failed, until: now + delay });
  try {
    const both = new Uint8Array(await unseal(m.device, m.byPin, "key:device"));
    const raw = new Uint8Array(await unseal(await pinKey(pin, m.salt), { iv: both.slice(0, 12), data: both.slice(12).buffer }, "key:pin"));
    const key = await aesKey(raw);
    raw.fill(0);
    await write(metaKey(who), { ...m, failed: 0, until: 0 });
    return { key };
  } catch {
    if (failed >= WIPE_AT) { await wipe(who); return { wiped: true }; }
    return delay ? { wait: delay } : { wrong: WIPE_AT - failed };
  }
}

export async function stored(who: string): Promise<Kind[]> {
  const found = await Promise.all(KINDS.map(async (k) => ((await read(docKey(who, k))) ? k : null)));
  return found.filter((k): k is Kind => k !== null);
}
/** Pages are image data URLs. The document kind is authenticated: one file cannot be passed off as another. */
export async function put(who: string, key: CryptoKey, kind: Kind, pages: string[]): Promise<void> {
  await write(docKey(who, kind), await seal(key, utf8(JSON.stringify({ pages: pages.slice(0, MAX_PAGES) })), docKey(who, kind)));
}
export async function get(who: string, key: CryptoKey, kind: Kind): Promise<string[]> {
  const s = await read<Sealed>(docKey(who, kind));
  if (!s) return [];
  return (JSON.parse(new TextDecoder().decode(await unseal(key, s, docKey(who, kind)))) as { pages: string[] }).pages;
}
export const remove = (who: string, kind: Kind) => drop(docKey(who, kind));
export async function wipe(who: string): Promise<void> {
  for (const k of KINDS) await drop(docKey(who, k));
  await drop(metaKey(who));
}
