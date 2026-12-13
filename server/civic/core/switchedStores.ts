/**
 * Which civic stores this process has moved to another database (S-256). Set only by storeSwitch.ts at start-up, read by asyncBridge.ts.
 * Its own file so that both can import it without a cycle.
 */
import type { Db } from "../../data";

export type SwitchableStore = "identity" | "issues" | "survey";
const switched = new Map<SwitchableStore, Db>();

export const switchedDb = (name: SwitchableStore): Db | null => switched.get(name) ?? null;
export const switchedStoreNames = (): SwitchableStore[] => [...switched.keys()];
export function useStoreDb(name: SwitchableStore, db: Db): void { switched.set(name, db); }
export function clearSwitchedStores(): void { switched.clear(); }
