import { invoke } from "@tauri-apps/api/core";

export interface BackupArea {
  databasePath: string;
  manualDir: string;
  autoFinal: string;
  lastAutoMs: number | null;
}

export type BackupWrite =
  | { status: "written"; path: string; bytes: number }
  | { status: "busy" }
  | { status: "current" };

export class BackupFailure extends Error {
  readonly stage: "snapshot" | "promote";

  constructor(stage: "snapshot" | "promote", reason: string) {
    super(reason);
    this.stage = stage;
  }
}

/** Looking up a folder never changes a staged snapshot. */
export function prepareBackupArea(source?: "automatic"): Promise<BackupArea> {
  const automatic = source === "automatic";
  return invoke<BackupArea>("prepare_backup_area", { automatic });
}

/** A null deadline requests a separate manual snapshot, including before an update. */
export async function writeDatabaseBackup(dueAt: number | null): Promise<BackupWrite> {
  try {
    return await invoke<BackupWrite>("write_database_backup", { dueAt });
  } catch (err) {
    if (err && typeof err === "object" && "stage" in err && "reason" in err &&
        (err.stage === "snapshot" || err.stage === "promote")) {
      throw new BackupFailure(err.stage, String(err.reason));
    }
    throw err;
  }
}
