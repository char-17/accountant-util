import { useState, useEffect } from "react";
import type Database from "@tauri-apps/plugin-sql";
import * as statusRepo from "../persistence/statusRepo";

interface UseCompletedKeysResult {
  /** "clientId:taskTypeId:year:month" for every completed task in the given months. */
  keys: Set<string> | null;
  refresh: () => void;
}

/**
 * Which client/task/month triples are already done, for the months a reminder
 * can point at.
 *
 * Reminders are computed from assignments and deadlines, which have no idea
 * whether the accountant already did the work. Without this the same finished
 * task would keep appearing as overdue until the assignment itself was closed.
 */
export function useCompletedKeys(
  db: Database | null,
  year: number
): UseCompletedKeysResult {
  const [result, setResult] = useState<{
    db: Database; year: number; nonce: number; keys: Set<string>;
  } | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!db) return;
    let active = true;
    void statusRepo.getCompletedKeys(db, year).then(keys => {
      if (active) setResult({ db, year, nonce, keys });
    }).catch(() => { if (active) setResult(null); });
    return () => { active = false; };
  }, [db, year, nonce]);

  const keys = result && result.db === db && result.year === year && result.nonce === nonce ? result.keys : null;
  return { keys, refresh: () => setNonce(n => n + 1) };
}
