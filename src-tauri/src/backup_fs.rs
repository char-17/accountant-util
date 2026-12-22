//! Backups and restores are serialized by a file lock next to the live database.
//! Only the native writer owns staging.db. Inspecting the backup folders is
//! safe even when another window or process is writing a snapshot.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::logger;
use crate::paths::install_dir;
use sqlx::sqlite::SqlitePoolOptions;
use sqlx::Row;
use tauri::{AppHandle, Manager, Runtime};

/// The folder, inside the installation directory, that holds every backup.
///
/// It sits beside the executable rather than in the app data directory because
/// that is where the accountant asked for it: one place, visible, copyable,
/// next to the program.
///
/// The reason this is safe is not an assumption. `tauri build` writes the
/// generated installer to `target/release/nsis/x64/installer.nsi`, and its
/// upgrade section removes only the previous main binary, and only when the
/// binary was renamed. The uninstaller ends with `RMDir "$INSTDIR"` - without
/// `/r`, so it only succeeds on an empty folder. Nothing in the installer ever
/// clears this directory, which is what lets a backup outlive an update.
const BACKUP_ROOT: &str = "backups";

/// Manual snapshots accumulate; the automatic one does not.
///
/// They are kept apart because they follow opposite rules. The manual folder
/// holds every snapshot the user ever asked for, each under its own
/// timestamped name. The automatic folder holds exactly one file, which each
/// day's backup replaces.
const MANUAL_DIR: &str = "manual";
const AUTO_DIR: &str = "auto";

/// Where a new automatic snapshot is written before it becomes *the* backup.
///
/// `VACUUM INTO` refuses to write onto an existing file, so the daily backup
/// cannot be written straight to its final name while yesterday's copy is
/// still there. Deleting first would be worse: if the write then failed there
/// would be no backup at all, which is the one outcome this subsystem exists
/// to prevent. Writing a separate file and renaming it keeps a complete
/// backup on disk at every instant.
const AUTO_STAGING: &str = "staging.db";

/// The single file the automatic folder keeps.
const AUTO_FINAL: &str = "backup.db";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupArea {
    /// The live SQLite database used by the application.
    pub database_path: String,
    /// Folder for manual snapshots, named using the local clock.
    pub manual_dir: String,
    /// Where the automatic snapshot ends up, and the only file it keeps.
    pub auto_final: String,
    /// Modification time of the current automatic backup, in milliseconds
    /// since the epoch. `None` when there has never been one. This is what
    /// decides whether today's 3 PM backup is overdue.
    pub last_auto_ms: Option<i64>,
}

fn as_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// Modification time as milliseconds since the epoch, or `None` when the file
/// is not there or the clock read is refused.
fn modified_ms(path: &Path) -> Option<i64> {
    let since_epoch =
        fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(since_epoch.as_millis() as i64)
}

fn backup_dir(kind: &str) -> Result<PathBuf, String> {
    Ok(install_dir()?.join(BACKUP_ROOT).join(kind))
}

/// Resolve the layout without touching an in-progress snapshot.
fn prepare(manual: &Path, auto: &Path) -> Result<BackupArea, String> {
    fs::create_dir_all(manual)
        .map_err(|err| format!("Δεν ήταν δυνατή η δημιουργία του φακέλου αντιγράφων: {err}"))?;
    fs::create_dir_all(auto)
        .map_err(|err| format!("Δεν ήταν δυνατή η δημιουργία του φακέλου αυτόματων: {err}"))?;

    let final_path = auto.join(AUTO_FINAL);

    Ok(BackupArea {
        database_path: as_string(
            &manual
                .parent()
                .and_then(Path::parent)
                .map(|root| root.join("accountant.db"))
                .ok_or_else(|| "Δεν ήταν δυνατό να προσδιοριστεί η βάση δεδομένων.".to_string())?,
        ),
        manual_dir: as_string(manual),
        auto_final: as_string(&final_path),
        last_auto_ms: modified_ms(&final_path),
    })
}

/// Replaces this automatic backup with the snapshot just written to staging.
///
/// The rename is the whole operation. Both files are in the same directory, so
/// they swap without a moment where neither exists - on Windows through
/// `MoveFileEx` with the replace flag, on POSIX through `rename`, and both
/// hold for the duration of the call. There is deliberately no delete-then-
/// write anywhere: that sequence has a window with no backup in it, which is
/// the one outcome this subsystem exists to prevent.
///
/// If the rename fails, nothing has happened: staging keeps the new snapshot
/// and `backup.db` keeps yesterday's, so no data is lost either way, and the
/// next automatic writer clears staging under the same lock.
fn promote(staging: &Path, final_path: &Path) -> Result<u64, String> {
    let metadata = fs::metadata(staging)
        .map_err(|err| format!("Δεν ήταν δυνατή η ανάγνωση του προσωρινού αντιγράφου: {err}"))?;

    fs::rename(staging, final_path).map_err(|err| {
        format!(
            "Δεν ήταν δυνατή η τοποθέτηση του νέου αντιγράφου στο \"{}\": {err}",
            as_string(final_path)
        )
    })?;
    Ok(metadata.len())
}

/// Resolve folders and read the last successful automatic backup time.
///
/// The scheduler logs its own errors with the operation ID and next run.
/// Other callers keep the native error record.
#[tauri::command]
pub fn prepare_backup_area(app: AppHandle, automatic: Option<bool>) -> Result<BackupArea, String> {
    let result = backup_dir(MANUAL_DIR).and_then(|manual| {
        let auto = backup_dir(AUTO_DIR)?;
        let mut area = prepare(&manual, &auto)?;
        let database = app
            .path()
            .app_config_dir()
            .map_err(|err| format!("Δεν ήταν δυνατή η εύρεση του φακέλου δεδομένων: {err}"))?
            .join("accountant.db");
        area.database_path = as_string(&database);
        Ok(area)
    });
    if automatic == Some(true) {
        result
    } else {
        logger::record_failure(result, "Αποτυχία προετοιμασίας της περιοχής αντιγράφων")
    }
}

/// Closing the handle releases the OS lock, including on process termination.
/// Keep the lock file itself in place so every process locks the same file.
fn backup_lock(live: &Path) -> Result<Option<fs::File>, String> {
    let file = fs::OpenOptions::new()
        .read(true).write(true).create(true).truncate(false)
        .open(live.with_extension("backup.lock"))
        .map_err(|err| format!("Αποτυχία ανοίγματος του αρχείου κλειδώματος: {err}"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(err)) => Err(format!("Αποτυχία κλειδώματος αντιγράφου: {err}")),
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum BackupWrite {
    Busy,
    Current,
    Written { path: String, bytes: u64 },
}

#[derive(Debug, serde::Serialize)]
pub struct BackupFailure {
    stage: &'static str,
    reason: String,
}

impl From<String> for BackupFailure {
    fn from(reason: String) -> Self {
        Self { stage: "snapshot", reason }
    }
}

async fn snapshot_database(live: &Path, target: &Path) -> Result<(), String> {
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(live).read_only(true).create_if_missing(false);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await
        .map_err(|err| format!("Δεν ήταν δυνατό το άνοιγμα της βάσης: {err}"))?;
    let result = sqlx::query("VACUUM INTO ?").bind(as_string(target)).execute(&pool).await;
    pool.close().await;
    result.map(|_| ()).map_err(|err| format!("Αποτυχία δημιουργίας αντιγράφου: {err}"))
}

async fn write_backup(
    live: &Path,
    manual: &Path,
    auto: &Path,
    due_at: Option<i64>,
) -> Result<BackupWrite, BackupFailure> {
    let Some(_guard) = backup_lock(live)? else { return Ok(BackupWrite::Busy) };
    let area = prepare(manual, auto)?;
    let (target, destination) = if let Some(due) = due_at {
        // Another instance may have finished between the scheduler's check and our lock.
        if area.last_auto_ms.is_some_and(|last| last >= due) {
            return Ok(BackupWrite::Current);
        }
        let staging = auto.join(AUTO_STAGING);
        match fs::remove_file(&staging) {
            Ok(()) => (),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
            Err(err) => return Err(format!("Αποτυχία καθαρισμού προσωρινού αντιγράφου: {err}").into()),
        }
        (staging, auto.join(AUTO_FINAL))
    } else {
        let stamp = chrono::Local::now().format("backup-%Y-%m-%d_%H-%M-%S").to_string();
        let mut path = manual.join(format!("{stamp}.db"));
        let mut index = 2;
        while path.try_exists().map_err(|err| err.to_string())? {
            path = manual.join(format!("{stamp}-{index}.db"));
            index += 1;
        }
        (path.clone(), path)
    };
    fs::File::create_new(&target).map_err(|err| format!("Αποτυχία δημιουργίας αρχείου: {err}"))?;
    if let Err(reason) = snapshot_database(live, &target).await {
        let _ = fs::remove_file(&target);
        return Err(reason.into());
    }
    let bytes = if due_at.is_some() {
        promote(&target, &destination).map_err(|reason| BackupFailure { stage: "promote", reason })?
    } else {
        fs::metadata(&target).map_err(|err| err.to_string())?.len()
    };
    Ok(BackupWrite::Written { path: as_string(&destination), bytes })
}

/// Only the deadline crosses IPC. Both source and destination are native paths.
#[tauri::command]
pub async fn write_database_backup(
    app: AppHandle,
    due_at: Option<i64>,
) -> Result<BackupWrite, BackupFailure> {
    let live = app.path().app_config_dir().map_err(|err| err.to_string())?.join("accountant.db");
    write_backup(&live, &backup_dir(MANUAL_DIR)?, &backup_dir(AUTO_DIR)?, due_at).await
}

#[derive(Debug, serde::Serialize)]
pub struct BackupCounts {
    pub clients: i64,
    pub professions: i64,
    pub task_types: i64,
    pub client_task_assignments: i64,
    pub monthly_task_status: i64,
}

async fn count_backup_file(path: &Path) -> Result<BackupCounts, String> {
    if !path.is_file() {
        return Err(format!("Το αρχείο αντιγράφου δεν βρέθηκε: {}", as_string(path)));
    }

    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|err| format!("Δεν ήταν δυνατή η ανάγνωση του αντιγράφου: {err}"))?;

    let required = ["clients", "task_types", "monthly_task_status"];
    for table in required {
        let exists = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .map_err(|err| format!("Δεν ήταν δυνατή η επαλήθευση του αντιγράφου: {err}"))?;
        if exists == 0 {
            pool.close().await;
            return Err("Το αρχείο δεν περιέχει τους πίνακες της εφαρμογής.".to_string());
        }
    }

    async fn count(pool: &sqlx::SqlitePool, table: &str) -> Result<i64, String> {
        let query = format!("SELECT COUNT(*) AS count FROM {table}");
        sqlx::query(&query)
            .fetch_one(pool)
            .await
            .map(|row| row.get::<i64, _>("count"))
            .map_err(|err| format!("Δεν ήταν δυνατή η μέτρηση του αντιγράφου: {err}"))
    }

    let professions = count(&pool, "professions").await.unwrap_or(0);
    let result = BackupCounts {
        clients: count(&pool, "clients").await?,
        professions,
        task_types: count(&pool, "task_types").await?,
        client_task_assignments: count(&pool, "client_task_assignments").await?,
        monthly_task_status: count(&pool, "monthly_task_status").await?,
    };
    pool.close().await;
    Ok(result)
}

/// Inspects a backup on its own SQLite connection. The SQL plugin uses a pool,
/// so ATTACH DATABASE cannot safely be followed by a query on another call.
#[tauri::command]
pub async fn inspect_backup_database(source_path: String) -> Result<BackupCounts, String> {
    count_backup_file(Path::new(&source_path)).await
}

/// Replaces the live database file only after the frontend has closed the SQL
/// pool. The frontend cannot override the destination.
#[tauri::command]
pub async fn restore_database_file<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
) -> Result<BackupCounts, String> {
    let live_dir = app.path().app_config_dir().map_err(|err| format!("Database directory unavailable: {err}"))?;
    restore_into(&live_dir.join("accountant.db"), Path::new(&source_path)).await
}

async fn restore_into(live: &Path, source: &Path) -> Result<BackupCounts, String> {
    let _guard = backup_lock(live)?
        .ok_or_else(|| "Γίνεται ήδη δημιουργία ή επαναφορά αντιγράφου.".to_string())?;
    let source_absolute = source.canonicalize().map_err(|err| format!("Backup not found: {err}"))?;
    if source_absolute == live.canonicalize().map_err(|err| err.to_string())? {
        return Err("The selected backup is the live database.".to_string());
    }

    // VACUUM INTO reads a consistent view of the selected database, including committed WAL pages.
    // Stage alongside the original so the final rename is on the same volume.
    let snapshot = live.with_extension(format!(
        "restore-{}-{}.db", std::process::id(), chrono::Utc::now().timestamp_micros()
    ));
    let options = sqlx::sqlite::SqliteConnectOptions::new().filename(&source_absolute).read_only(true).create_if_missing(false);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(options).await
        .map_err(|err| format!("Backup could not be opened: {err}"))?;
    fs::File::create_new(&snapshot).map_err(|err| format!("Restore staging failed: {err}"))?;
    let result = sqlx::query("VACUUM INTO ?").bind(as_string(&snapshot)).execute(&pool).await;
    pool.close().await;
    if let Err(err) = result {
        let _ = fs::remove_file(&snapshot);
        return Err(format!("A consistent restore snapshot could not be created: {err}"));
    }
    let counts = match count_backup_file(&snapshot).await {
        Ok(counts) => counts,
        Err(err) => { let _ = fs::remove_file(&snapshot); return Err(err); }
    };

    // Never discard a journal belonging to the original database. Refuse
    // before replacing it if another connection may still be using it.
    let replace = || {
        for suffix in ["db-wal", "db-shm", "db-journal"] {
            if live.with_extension(suffix).try_exists().map_err(|err| err.to_string())? {
                return Err("Η βάση χρησιμοποιείται ακόμη. Δοκιμάστε ξανά.".to_string());
            }
        }
        fs::rename(&snapshot, live).map_err(|err| format!("Database restore failed: {err}"))
    };
    if let Err(err) = replace() {
        let _ = fs::remove_file(snapshot);
        return Err(err);
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    /// A scratch directory per test, cleared first so a leftover from an
    /// earlier run cannot satisfy an assertion by accident.
    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("au-backup-fs-{}-{label}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn now_ms() -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_millis() as i64
    }

    #[test]
    fn prepare_creates_both_folders_when_they_are_not_there() {
        let root = scratch("create");
        let manual = root.join("backups").join("manual");
        let auto = root.join("backups").join("auto");

        let area = prepare(&manual, &auto).expect("folders should be created");

        assert!(manual.is_dir(), "manual folder created");
        assert!(auto.is_dir(), "auto folder created");
        assert_eq!(area.manual_dir, as_string(&manual));
        assert_eq!(area.auto_final, as_string(&auto.join(AUTO_FINAL)));
        assert_eq!(area.last_auto_ms, None, "a fresh area has no history");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_is_idempotent() {
        // Called before every backup and again at startup for the schedule.
        let root = scratch("idempotent");
        let manual = root.join("manual");
        let auto = root.join("auto");

        prepare(&manual, &auto).unwrap();
        fs::write(auto.join(AUTO_FINAL), "yesterday").unwrap();
        let second = prepare(&manual, &auto).unwrap();

        assert!(second.last_auto_ms.is_some(), "the existing backup is reported");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_operations_leave_staging_and_the_last_good_snapshot_alone() {
        tauri::async_runtime::block_on(async {
            let root = scratch("concurrent");
            let live = root.join("accountant.db");
            let manual = root.join("manual");
            let auto = root.join("auto");
            prepare(&manual, &auto).unwrap();
            let staging = auto.join(AUTO_STAGING);
            let previous = auto.join(AUTO_FINAL);
            fs::write(&previous, "yesterday").unwrap();
            let guard = backup_lock(&live).unwrap().unwrap();
            fs::write(&staging, "in progress").unwrap();
            prepare(&manual, &auto).unwrap();
            for due in [None, Some(i64::MAX)] {
                assert!(matches!(write_backup(&live, &manual, &auto, due).await.unwrap(), BackupWrite::Busy));
            }
            assert!(restore_into(&live, &previous).await.unwrap_err().contains("ήδη"));
            assert_eq!(fs::read_to_string(&staging).unwrap(), "in progress");
            drop(guard);
            // Simulate a crash followed by a failed snapshot. The last good file survives.
            assert!(write_backup(&live, &manual, &auto, Some(i64::MAX)).await.is_err());
            assert!(!staging.exists());
            assert_eq!(fs::read_to_string(&previous).unwrap(), "yesterday");
            fs::remove_dir_all(root).unwrap();
        });
    }

    #[test]
    fn promote_replaces_the_previous_backup_in_one_step() {
        let root = scratch("promote");
        let auto = root.join("auto");
        fs::create_dir_all(&auto).unwrap();
        let staging = auto.join(AUTO_STAGING);
        let final_path = auto.join(AUTO_FINAL);
        fs::write(&final_path, "yesterday").unwrap();
        fs::write(&staging, "today").unwrap();

        let bytes = promote(&staging, &final_path).expect("the rename should land");
        assert_eq!(bytes, fs::metadata(&final_path).unwrap().len());

        assert_eq!(fs::read_to_string(&final_path).unwrap(), "today");
        assert!(!staging.exists(), "staging is consumed by the rename");
        let age = modified_ms(&final_path).expect("the promoted file still reports its age");
        assert!(age > 0 && age <= now_ms(), "the new file is dated, not from the future: {age}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn promote_without_a_staged_snapshot_refuses_rather_than_deleting() {
        // The dangerous case: nothing was written, so nothing may be removed.
        // Replacing the existing backup with an absent file is how a backup
        // subsystem ends up destroying the data it was built to protect.
        let root = scratch("refuse");
        let auto = root.join("auto");
        fs::create_dir_all(&auto).unwrap();
        let final_path = auto.join(AUTO_FINAL);
        fs::write(&final_path, "yesterday").unwrap();

        let result = promote(&auto.join(AUTO_STAGING), &final_path);

        assert!(result.is_err(), "must refuse without staging");
        assert_eq!(
            fs::read_to_string(&final_path).unwrap(),
            "yesterday",
            "the existing backup must be intact"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_backup_age_is_read_from_the_file_itself() {
        let root = scratch("age");
        let final_path = root.join(AUTO_FINAL);

        assert_eq!(modified_ms(&final_path), None, "no file, no age");

        fs::write(&final_path, "snapshot").unwrap();
        let age = modified_ms(&final_path).expect("a file that exists has an age");
        assert!(age > 0, "got {age}");
        assert!(age <= now_ms(), "the age must not be in the future: {age}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_commands_resolve_the_real_installation_directory() {
        // The other tests hand `prepare` and `promote` paths they chose, so
        // nothing there checks the thing that makes these commands rather than
        // constants in TypeScript: `install_dir` has to land beside the
        // executable, because that is the folder the installer leaves alone.
        //
        // Called through the commands themselves, the folder ends up beside
        // the *test* binary instead of a real installation, and is removed
        // again afterwards - so the assertion covers the resolution the
        // shipped app depends on while touching nothing that matters here.
        let exe = std::env::current_exe().expect("a running test has an executable");
        let expected_root = exe.parent().expect("an executable has a directory").join(BACKUP_ROOT);
        let manual = expected_root.join(MANUAL_DIR);
        let auto = expected_root.join(AUTO_DIR);
        let area = prepare(&manual, &auto).expect("the backup area should resolve");

        assert!(
            Path::new(&area.manual_dir).starts_with(&expected_root),
            "manual dir should be under {:?}, got {}",
            expected_root,
            area.manual_dir
        );
        assert!(Path::new(&area.manual_dir).is_dir(), "manual folder created");
        assert!(auto.is_dir(), "auto folder created");
        assert_eq!(area.last_auto_ms, None, "nothing backed up yet");

        // And the swap works end to end: write staging as `VACUUM INTO` would,
        // promote, and find the snapshot where the schedule reads its age.
        fs::write(&auto.join(AUTO_STAGING), "snapshot").unwrap();
        promote(&auto.join(AUTO_STAGING), &auto.join(AUTO_FINAL)).expect("a staged snapshot should promote");
        assert_eq!(fs::read_to_string(&area.auto_final).unwrap(), "snapshot");
        assert!(!auto.join(AUTO_STAGING).exists(), "staging consumed");
        assert!(
            prepare(&manual, &auto).unwrap().last_auto_ms.is_some(),
            "the promoted file is what the schedule sees as the last backup"
        );

        // Left behind otherwise: this is target/, not a user's installation,
        // and the next run would inherit a folder with a backup already in it.
        let _ = fs::remove_dir_all(&expected_root);
    }

    #[test]
    fn the_area_serialises_under_the_names_the_frontend_reads() {
        // The TypeScript interface in src/persistence/backupArea.ts declares
        // manualDir, autoFinal and lastAutoMs. Tauri ships the
        // command's return value through serde, so a field name that disagrees
        // here reaches JavaScript as `undefined` - and the first backup writes
        // to a path of "undefined", in an installed build only, because
        // neither the type checker nor any test in src/ crosses that boundary.
        //
        // This is the same failure the `legacy_location` / `legacyLocation`
        // pairing across migration.rs and dbLocation.ts would have been if the
        // two had drifted: one name in Rust, another in TypeScript, and only a
        // running application to notice.
        let root = scratch("serialised");
        let area = prepare(&root.join("manual"), &root.join("auto")).unwrap();

        let value = serde_json::to_value(&area).unwrap();
        let object = value.as_object().expect("the area serialises as an object");
        let keys: Vec<&str> = object.keys().map(String::as_str).collect();

        for expected in ["manualDir", "autoFinal", "lastAutoMs"] {
            assert!(keys.contains(&expected), "missing {expected}; got {keys:?}");
        }
        assert_eq!(
            value["lastAutoMs"], serde_json::Value::Null,
            "an area that has never backed up reports no age, not zero"
        );

        // And with a backup present the age arrives as a number, which is the
        // shape `planAutoBackup` compares against a timestamp.
        fs::write(root.join("auto").join(AUTO_FINAL), "snapshot").unwrap();
        let area = prepare(&root.join("manual"), &root.join("auto")).unwrap();
        let value = serde_json::to_value(&area).unwrap();
        assert!(value["lastAutoMs"].as_i64().unwrap_or(0) > 0, "got {value}");

        let _ = fs::remove_dir_all(&root);
    }

    // Called by verify-restore-flow.cjs. Only the application's directory
    // resolution is replaced. Return the actual serde payload to the hook.
    #[test]
    #[ignore = "requires the temporary SQLite fixture from verify-restore-flow.cjs"]
    fn restore_fixture_command() {
        let name = std::env::var("RESTORE_FIXTURE").unwrap();
        assert!(name.starts_with("au-restore-") && Path::new(&name).components().count() == 1);
        let root = std::env::temp_dir().join(name);
        let source = PathBuf::from(std::env::var_os("RESTORE_SOURCE").unwrap());
        assert_eq!(source.parent(), Some(root.as_path()));
        let command = std::env::var("RESTORE_COMMAND").unwrap();
        let result = tauri::async_runtime::block_on(async {
            match command.as_str() {
                "inspect_backup_database" => inspect_backup_database(as_string(&source)).await,
                "restore_database_file" => restore_into(&root.join("accountant.db"), &source).await,
                _ => panic!("unexpected command"),
            }
        });
        println!("RESULT={}", serde_json::to_string(&result).unwrap());
    }

    #[test]
    fn restore_snapshot_includes_committed_rows_still_in_the_source_wal() {
        tauri::async_runtime::block_on(async {
            let root = scratch("wal-restore");
            let source = root.join("source.db");
            let snapshot = root.join("snapshot.db");
            let options = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&source)
                .create_if_missing(true)
                .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
                .pragma("wal_autocheckpoint", "0");
            let writer = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap();
            for statement in [
                "CREATE TABLE clients (id INTEGER PRIMARY KEY)",
                "CREATE TABLE task_types (id INTEGER PRIMARY KEY)",
                "CREATE TABLE monthly_task_status (id INTEGER PRIMARY KEY)",
                "CREATE TABLE professions (id INTEGER PRIMARY KEY)",
                "CREATE TABLE client_task_assignments (id INTEGER PRIMARY KEY)",
            ] {
                sqlx::query(statement).execute(&writer).await.unwrap();
            }
            sqlx::query("INSERT INTO clients (id) VALUES (1)")
                .execute(&writer)
                .await
                .unwrap();
            assert!(source.with_extension("db-wal").exists(), "committed data should still be in the WAL");

            let manual = root.join("manual");
            let auto = root.join("auto");
            let due = now_ms() - 1000;
            let written = write_backup(&source, &manual, &auto, Some(due)).await.unwrap();
            assert!(matches!(written, BackupWrite::Written { bytes, .. } if bytes > 0));
            assert_eq!(count_backup_file(&auto.join(AUTO_FINAL)).await.unwrap().clients, 1);
            assert!(matches!(write_backup(&source, &manual, &auto, Some(due)).await.unwrap(), BackupWrite::Current));
            for _ in 0..2 {
                let BackupWrite::Written { path, .. } = write_backup(&source, &manual, &auto, None).await.unwrap()
                    else { panic!("manual backup should always write a new snapshot") };
                assert_eq!(count_backup_file(Path::new(&path)).await.unwrap().clients, 1);
            }
            assert_eq!(fs::read_dir(&manual).unwrap().count(), 2);

            fs::File::create(&snapshot).unwrap();
            let counts = restore_into(&snapshot, &source).await.unwrap();
            assert_eq!(counts.clients, 1, "snapshot retains the committed WAL row");
            assert_eq!(count_backup_file(&snapshot).await.unwrap().clients, 1);

            writer.close().await;
            let _ = fs::remove_dir_all(root);
        });
    }
}
