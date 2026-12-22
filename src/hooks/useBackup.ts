import { useCallback, useRef, useState } from "react";
import { open, confirm } from "@tauri-apps/plugin-dialog";
import Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import { toMessage } from "../utils/errors";
import { logEvent } from "../utils/logging";
import { describeCounts, type TableCounts } from "../persistence/backupRepo";
import { prepareBackupArea, writeDatabaseBackup, type BackupArea, type BackupWrite } from "../persistence/backupArea";

export type RunAutoBackup = (dueAt: number) => Promise<BackupWrite>;

interface UseBackupResult {
  /** Non-null while a backup or restore is running; disables the buttons. */
  busy: "backup" | "restore" | null;
  /** Writes a snapshot to the manual folder and returns where it landed. */
  backup: () => Promise<string>;
  /**
   * Writes today's automatic snapshot and swaps it in over yesterday's.
   * Unlike `backup` it asks nothing: the schedule behind it runs whether or
   * not anybody is watching, and a dialog at 3 PM would be an interruption
   * dressed as a confirmation.
   */
  autoBackup: RunAutoBackup;
  /** Resolves to null when the dialog was dismissed or the user declined. */
  restore: () => Promise<TableCounts | null>;
  area: BackupArea | null;
  onAreaReady: (area: BackupArea) => void;
}

const NO_DATABASE = "Η βάση δεδομένων δεν είναι ακόμη διαθέσιμη.";
const BUSY = "Γίνεται ήδη δημιουργία ή επαναφορά αντιγράφου. Δοκιμάστε ξανά σε λίγο.";

export function useBackup(db: Database | null): UseBackupResult {
  const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
  const [area, setArea] = useState<BackupArea | null>(null);
  // Claim the window synchronously, including while a native dialog is open.
  // The backend separately locks the database across processes.
  const active = useRef(false);
  const begin = useCallback((kind: "backup" | "restore") => {
    if (active.current) return false;
    active.current = true;
    setBusy(kind);
    return true;
  }, []);
  const finish = useCallback(() => {
    active.current = false;
    setBusy(null);
  }, []);

  const backup = useCallback(async (): Promise<string> => {
    if (!db) throw new Error(NO_DATABASE);
    if (!begin("backup")) throw new Error(BUSY);
    try {
      const result = await writeDatabaseBackup(null);
      if (result.status !== "written") throw new Error(BUSY);
      return result.path;
    } catch (err) {
      await logEvent("error", `Το χειροκίνητο αντίγραφο ασφαλείας δεν ολοκληρώθηκε: ${toMessage(err)}`);
      throw err;
    } finally {
      finish();
    }
  }, [db, begin, finish]);

  const autoBackup = useCallback<RunAutoBackup>(async (dueAt) => {
    if (!db) throw new Error(NO_DATABASE);
    if (!begin("backup")) return { status: "busy" };
    try {
      return await writeDatabaseBackup(dueAt);
    } finally {
      finish();
    }
  }, [db, begin, finish]);

  const restore = useCallback(async (): Promise<TableCounts | null> => {
    if (!db) return null;
    if (!begin("restore")) throw new Error(BUSY);
    try {
      // Point the dialog at the folder the application writes to, so restoring
      // one of its own backups does not start from wherever the dialog was last
      // opened. A failure here costs nothing - the dialog still opens - which is
      // why it is caught rather than propagated.
      let manualDir: string | undefined;
      try {
        manualDir = (await prepareBackupArea()).manualDir;
      } catch (err) {
        console.error("Δεν ήταν δυνατό να προσδιοριστεί ο φάκελος των αντιγράφων:", err);
      }

      const source = await open({
        title: "Επιλογή αντιγράφου για επαναφορά",
        multiple: false,
        filters: [{ name: "Βάση δεδομένων", extensions: ["db"] }],
        defaultPath: manualDir,
      });
      if (!source || Array.isArray(source)) return null;

      const counts = await invoke<TableCounts>("inspect_backup_database", { sourcePath: source });

      // Replacing the data is irreversible, so ask before doing it.
      const approved = await confirm(
        `Θα αντικατασταθούν τα τωρινά δεδομένα με τα παρακάτω:\n\n` +
          `${describeCounts(counts)}\n\n` +
          `Τυχόν αλλαγές από την τελευταία αποθήκευση θα χαθούν. Συνέχεια;`,
        { title: "Επαναφορά αντιγράφου", kind: "warning", okLabel: "Επαναφορά", cancelLabel: "Άκυρο" }
      );
      if (!approved) return null;

      // The SQL plugin uses a connection pool. Closing it before the Rust
      // command replaces the file avoids a connection-specific ATTACH and
      // also lets the next launch run migrations against older backups.
      await db.close(db.path);
      try {
        await invoke("restore_database_file", { sourcePath: source });
      } catch (restoreError) {
        // The plugin resolves every query by path. Registering a new pool
        // under the same key keeps all existing Database handles usable.
        try {
          await Database.load(db.path);
        } catch (reopenError) {
          throw new Error(`${toMessage(restoreError)} Η βάση δεν άνοιξε ξανά: ${toMessage(reopenError)}`);
        }
        throw restoreError;
      }
      window.location.reload();
      return counts;
    } catch (err) {
      await logEvent("error", `Η επαναφορά αντιγράφου δεν ολοκληρώθηκε: ${toMessage(err)}`);
      throw err;
    } finally {
      finish();
    }
  }, [db, begin, finish]);

  return { busy, backup, autoBackup, restore, area, onAreaReady: setArea };
}
