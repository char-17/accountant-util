import { useState, useEffect, useRef, useMemo } from "react";
import type { SaveFinance } from "./domain/taskFinance";
import type { TaskType, Profession } from "./domain/types";
import { useDatabase } from "./hooks/useDatabase";
import { useClients } from "./hooks/useClients";
import { useTasks } from "./hooks/useTasks";
import { useProfessions } from "./hooks/useProfessions";
import { useMonthlyStatus } from "./hooks/useMonthlyStatus";
import { useAssignments } from "./hooks/useAssignments";
import { useCompletedKeys } from "./hooks/useCompletedKeys";
import { useReports } from "./hooks/useReports";
import { MonthPicker } from "./components/MonthPicker";
import { ClientList } from "./components/ClientList";
import { MonthlySummary } from "./components/MonthlySummary";
import { ClientTab } from "./components/ClientTab";
import { TaskCatalog } from "./components/TaskCatalog";
import { ProfessionCatalog } from "./components/ProfessionCatalog";
import { FileMenu } from "./components/FileMenu";
import { SettingsMenu } from "./components/SettingsMenu";
import { Reminders } from "./components/Reminders";
import { MonthlyBillingDialog } from "./components/MonthlyBillingDialog";
import type { BillingAction } from "./domain/billing";
import { MonthlyWorklist } from "./components/MonthlyWorklist";
import { ReportsView } from "./components/ReportsView";
import { Toaster } from "./components/Toaster";
import { useToasts } from "./hooks/useToasts";
import { useWorklistFilters } from "./hooks/useWorklistFilters";
import { useExportReport } from "./hooks/useExportReport";
import { buildCsvReport, buildFinancialCsv } from "./domain/exportReport";
import { REPORT_BASIS_LABELS, reportRangeLabel } from "./domain/report";
import { useBackup } from "./hooks/useBackup";
import { useAutoBackup } from "./hooks/useAutoBackup";
import { CloseGuard } from "./components/CloseGuard";
import { UpdateDialog } from "./components/UpdateDialog";
import { useAutoUpdate } from "./hooks/useAutoUpdate";
import { useDesktopNotifications } from "./hooks/useDesktopNotifications";
import { recordVersionLaunch } from "./appInfo";
import { getReminderCandidates } from "./domain/notifications";
import { HIGHLIGHT_PULSE_MS, UPDATE_CHECK_DELAY_MS, UPDATE_POLL_INTERVAL_MS } from "./domain/appConfig";
import "./App.css";
import "./components/MonthlyBilling.css";

type View = "dashboard" | "tasks" | "professions" | "reports";

type NavIconName = "home" | "tasks" | "professions" | "reports";

const COMPACT_SIDEBAR_QUERY = "(max-width: 1100px)";

function NavIcon({ name }: { name: NavIconName }) {
  return (
    <span className="nav-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        {name === "home" && (
          <>
            <path d="m3.5 10.5 8.5-7 8.5 7" />
            <path d="M5.5 9.5V21h13V9.5M9.5 21v-6h5v6" />
          </>
        )}
        {name === "tasks" && (
          <>
            <path d="m4 6.5 1.5 1.5L8 5.5M10.5 7H20" />
            <path d="m4 12 1.5 1.5L8 11M10.5 12.5H20" />
            <path d="m4 17.5 1.5 1.5L8 16.5M10.5 18H20" />
          </>
        )}
        {name === "professions" && (
          <>
            <rect x="4" y="4" width="6" height="6" rx="1" />
            <rect x="14" y="4" width="6" height="6" rx="1" />
            <rect x="4" y="14" width="6" height="6" rx="1" />
            <rect x="14" y="14" width="6" height="6" rx="1" />
          </>
        )}
        {name === "reports" && (
          <>
            <path d="M5 20V11M12 20V4M19 20v-6" />
            <path d="M3.5 20h17" />
          </>
        )}
      </svg>
    </span>
  );
}

const DESKTOP_NOTIFICATIONS_PREFERENCE = "accountant-util.desktop-notifications-enabled";

function App() {
  const {
    db,
    loading: dbLoading,
    error: dbError,
    migrationWarning,
  } = useDatabase();
  const toasts = useToasts();
  const [lastUpdateAt] = useState(() => recordVersionLaunch()?.updatedAt || null);
  const [currentDate, setCurrentDate] = useState(new Date());
  const [selectedClientId, setSelectedClientId] = useState<number | null>(null);
  const [billingEntry, setBillingEntry] = useState<{client: {id: number; name: string}; action: BillingAction} | null>(null);
  const [activeView, setActiveView] = useState<View>("dashboard");
  const [compactLayout, setCompactLayout] = useState(
    () => window.matchMedia("(max-width: 1250px)").matches
  );
  const [compactSidebarLayout, setCompactSidebarLayout] = useState(
    () => window.matchMedia(COMPACT_SIDEBAR_QUERY).matches
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => window.localStorage.getItem("accountant-sidebar-collapsed") === "true"
  );
  const [compactSidebarOverride, setCompactSidebarOverride] = useState<boolean | null>(null);

  const effectiveSidebarCollapsed = compactSidebarLayout
    ? compactSidebarOverride ?? true
    : sidebarCollapsed;

  useEffect(() => {
    const compactViewport = window.matchMedia(COMPACT_SIDEBAR_QUERY);
    const syncLayout = () => {
      setCompactSidebarLayout(compactViewport.matches);
      setCompactSidebarOverride(null);
    };
    const overviewViewport = window.matchMedia("(max-width: 1250px)");
    const syncOverviewLayout = () => setCompactLayout(overviewViewport.matches);
    syncLayout();
    syncOverviewLayout();
    compactViewport.addEventListener("change", syncLayout);
    overviewViewport.addEventListener("change", syncOverviewLayout);
    return () => {
      compactViewport.removeEventListener("change", syncLayout);
      overviewViewport.removeEventListener("change", syncOverviewLayout);
    };
  }, []);

  const handleSidebarCollapsedChange = (collapsed: boolean) => {
    if (compactSidebarLayout) {
      setCompactSidebarOverride(collapsed);
      return;
    }
    setSidebarCollapsed(collapsed);
  };
  const [showClientTab, setShowClientTab] = useState(false);
  // The client roster is collapsed by default: the accountant's actual work is
  // the month's worklist in the centre, and with 44 clients the roster is long
  // enough to push it out of view. The chosen client is remembered either way,
  // so collapsing never clears the filter.
  const [clientsCollapsed, setClientsCollapsed] = useState(true);
  // Which client's card in the worklist is pulsing, and the timer that ends it.
  const [highlightClientId, setHighlightClientId] = useState<number | null>(null);
  const highlightTimer = useRef<number | null>(null);

  const year = currentDate.getFullYear();
  const month = currentDate.getMonth() + 1;

  const {
    clients,
    filteredClients,
    loading: clientsLoading,
    searchQuery,
    setSearchQuery,
    createClient,
    updateClient,
    deleteClient,
    refresh: refreshClients,
  } = useClients(db);
  const { tasks, usage: taskUsage, createTask, updateTask, deleteTask, suggestColor, refresh: refreshTasks } = useTasks(db);
  const {
    professions,
    clientCounts: professionClientCounts,
    createProfession,
    updateProfession,
    deleteProfession,
    suggestColor: suggestProfessionColor,
    refresh: refreshProfessions,
  } = useProfessions(db);
  const {
    statuses,
    loading: statusLoading,
    error: statusError,
    markCompleted,
    markPending,
    saveFinance,
    refresh: refreshStatus,
  } = useMonthlyStatus(db, year, month);
  const { assignments, refresh: refreshAssignments } = useAssignments(db);

  // Selecting a client in the left list narrows the worklist to that client,
  // which is what "επιλογή πελάτη ενημερώνει τη σύνοψη δεξιά" asks for. The worklist's
  // own per-client filter drives the same value, so the two controls cannot drift.
  const handleSelectClient = (id: number | null) => {
    setSelectedClientId(id);
  };

  const filters = useWorklistFilters(statuses, year, month, selectedClientId, handleSelectClient);

  // The pickers need the full list, not the filtered rows, so the accountant can
  // switch to a client whose work is currently filtered out.
  const clientOptions = useMemo(
    () => clients.map((c) => ({ id: c.id, name: c.name })),
    [clients]
  );
  const taskOptions = useMemo(
    () => tasks.map((t) => ({ id: t.id, name: t.name })),
    [tasks]
  );
  // Only the professions that are in use are worth filtering by: a retired
  // profession classifies nobody, so it would only ever match an empty list.
  const professionOptions = useMemo(
    () => professions.filter((p) => p.isActive).map((p) => ({ id: p.id, name: p.name })),
    [professions]
  );
  const professionColors = useMemo(
    () => Object.fromEntries(professions.map((p) => [p.id, p.color])),
    [professions]
  );

  // A reminder points at a client in the month's worklist: select them and pulse
  // their card so the eye lands on it. The pulse is cleared by a timer so it can
  // never sit on the wrong card afterwards.
  const focusClientInWorklist = (id: number, reminderYear: number, reminderMonth: number) => {
    setCurrentDate(new Date(reminderYear, reminderMonth - 1, 1));
    setSelectedClientId(id);
    setHighlightClientId(id);
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlightClientId(null), HIGHLIGHT_PULSE_MS);
  };

  useEffect(() => {
    return () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const timer = window.setTimeout(() => setToday(new Date()), Math.max(0, midnight.getTime() - Date.now()));
    return () => window.clearTimeout(timer);
  }, [today]);
  const { keys: completedKeys, refresh: refreshCompletedKeys } = useCompletedKeys(db, today.getFullYear());

  const reports = useReports(db, year, month, activeView === "reports");

  const [desktopNotifications, setDesktopNotifications] = useState(
    () => window.localStorage.getItem(DESKTOP_NOTIFICATIONS_PREFERENCE) !== "false"
  );
  const desktop = useDesktopNotifications(desktopNotifications);

  async function changeDesktopNotifications(enable: boolean) {
    const granted = enable && await desktop.askForPermission();
    setDesktopNotifications(granted);
    window.localStorage.setItem(DESKTOP_NOTIFICATIONS_PREFERENCE, String(granted));
    if (enable && !granted) {
      toasts.error("Δεν δόθηκε άδεια για ειδοποιήσεις. Ελέγξτε τις ρυθμίσεις ειδοποιήσεων των Windows.");
    } else {
      toasts.success(granted ? "Οι ειδοποιήσεις Windows ενεργοποιήθηκαν." : "Οι ειδοποιήσεις Windows απενεργοποιήθηκαν.");
    }
  }

  const exporter = useExportReport();
  const reportClient = reports.clientId === null ? "Όλοι οι πελάτες" :
    clients.find(client => client.id === reports.clientId)?.name ?? "Επιλεγμένος πελάτης";
  const reportScope = activeView === "reports" ? {
    hasRows: !reports.loading && !reports.error && reports.groups.length > 0,
    label: [REPORT_BASIS_LABELS[reports.basis], reportRangeLabel(reports.range), reportClient].join(" · "),
  } : undefined;

  // Exports the rows the user is actually looking at, with the active filters
  // noted in the file so the numbers are traceable later.
  const handleExportCsv = async () => {
    try {
      if (reportScope && !reportScope.hasRows) return;
      const csv = reportScope
        ? buildFinancialCsv(reports.groups, reports.basis, reports.range, reportClient, reports.invoicedUnpaid)
        : buildCsvReport({
          year,
          month,
          statuses: filters.filtered,
          summary: filters.summary,
          filterDescription: filters.isFiltered
            ? `ναι (${filters.filtered.length} από ${filters.totalCount})`
            : undefined,
        });
      const path = await exporter.exportCsv(csv);
      if (path === null) toasts.info("Η αποθήκευση ακυρώθηκε.");
      else toasts.success("Η αναφορά αποθηκεύτηκε.");
    } catch (reason) {
      toasts.error(`Αποτυχία εξαγωγής αναφοράς: ${reason instanceof Error ? reason.message : String(reason)}`);
    }
  };

  // Mirror the in-app reminder list into Windows notifications. The key
  // includes the due date so a new period notifies again, and completed work is
  // left out so a finished task does not keep popping up a Windows toast.
  useEffect(() => {
    if (!completedKeys) return;
    const due = getReminderCandidates(assignments, completedKeys, today);
    void desktop.notify(due, (item) => item.key, (item) => item.body);
  }, [assignments, desktop, completedKeys, today]);

  const selectedClient = clients.find((c) => c.id === selectedClientId) || null;

  const handleOpenClient = (id: number) => {
    setSelectedClientId(id);
    setShowClientTab(true);
  };

  const handleCloseClientTab = () => {
    setShowClientTab(false);
  };

  // Rethrows so ClientForm can show the failure inline as well as via toast,
  // and only closes the create panel when the client actually exists.
  const handleClientCreated = async (data: Parameters<typeof createClient>[0]) => {
    try {
      const id = await createClient(data);
      handleRefresh();
      handleOpenClient(id);
      toasts.success("Ο πελάτης δημιουργήθηκε.");
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      toasts.error(`Αποτυχία δημιουργίας πελάτη: ${raw}`);
      throw err;
    }
  };

  const handleClientSaved = async (id: number, data: Parameters<typeof updateClient>[1]) => {
    await updateClient(id, data);
    toasts.success("Ο πελάτης αποθηκεύτηκε.");
  };

  const handleClientDeleted = async (id: number) => {
    await toasts.run(
      async () => {
        await deleteClient(id);
        if (selectedClientId === id) {
          setSelectedClientId(null);
          setShowClientTab(false);
        }
        handleRefresh();
      },
      { success: "Ο πελάτης διαγράφηκε.", failure: "Αποτυχία διαγραφής πελάτη" }
    );
  };

  const handleRefresh = () => {
    void refreshClients();
    void refreshTasks();
    void refreshProfessions();
    void refreshStatus();
    void refreshAssignments();
    void refreshCompletedKeys();
    void reports.refresh();
  };

  // A restore replaces every table, so everything on screen has to reload.
  const backup = useBackup(db);

  // The daily backup at 3 PM, or on the next launch if that moment passed
  // while the program was closed. `toasts.error` is passed rather than a
  // wrapper around it: it is a useCallback with stable dependencies, so the
  // effect does not restart on every render - a fresh arrow function here
  // would clear the timer each time and the schedule would never fire.
  useAutoBackup(db, backup.autoBackup, toasts.error, backup.onAreaReady);

  // Update checking. The startup pass is silent, but every installation first
  // creates a manual snapshot through the same tested backup path.
  const updater = useAutoUpdate({
    beforeInstall: async () => { await backup.backup(); },
  });
  const checkForUpdates = updater.check;
  useEffect(() => {
    if (!db) return;
    const check = () => { void checkForUpdates(); };
    const startup = window.setTimeout(check, UPDATE_CHECK_DELAY_MS);
    const interval = window.setInterval(check, UPDATE_POLL_INTERVAL_MS);
    window.addEventListener("online", check);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
      window.removeEventListener("online", check);
    };
  }, [db, checkForUpdates]);

  // A manual check always answers - up to date, an update, or why it failed.
  const handleCheckUpdates = async () => {
    const result = await checkForUpdates({ manual: true });
    if (result.status === "update" || result.status === "busy") return;
    if (result.status === "error") {
      toasts.error(`Αποτυχία ελέγχου ενημερώσεων: ${result.message}`);
      return;
    }
    if (result.status === "unavailable") {
      toasts.info("Ο έλεγχος ενημερώσεων δεν είναι διαθέσιμος σε αυτή την έκδοση.");
      return;
    }
    toasts.success("Είστε ήδη στην πιο πρόσφατη έκδοση.");
  };

  const handleBackup = async () => {
    await toasts.run(
      async () => {
        // No dialog to dismiss: the menu item says where it writes, so a null
        // back used to mean "cancelled" and now can only mean "refused". Both
        // surface through the failure toast below.
        const path = await backup.backup();
        toasts.success(`Αντίγραφο αποθηκεύτηκε:\n${path}`);
      },
      { success: "", failure: "Αποτυχία δημιουργίας αντιγράφου" }
    );
  };

  const handleRestore = async () => {
    await toasts.run(
      async () => {
        const counts = await backup.restore();
        // The dialog was dismissed or the user declined the confirmation.
        if (counts === null) return;
        toasts.success(`Η επαναφορά ολοκληρώθηκε (${counts.clients} ${counts.clients === 1 ? "πελάτης" : "πελάτες"}).`);
      },
      { success: "", failure: "Αποτυχία επαναφοράς" }
    );
  };

  // Any change to a client can affect its assignments, the reminders derived
  // from them, and the monthly counts - so refresh everything rather than
  // guessing which views are stale.
  const handleClientUpdated = () => {
    handleRefresh();
  };

  const handleToggleStatus = async (
    clientId: number,
    taskTypeId: number,
    completed: boolean
  ) => {
    await toasts.run(
      async () => {
        if (completed) {
          await markCompleted(clientId, taskTypeId);
        } else {
          await markPending(clientId, taskTypeId);
        }
      },
      {
        success: completed ? "Η εργασία σημειώθηκε ως ολοκληρωμένη." : "Η εργασία επανήλθε σε εκκρεμή.",
        failure: "Αποτυχία ενημέρωσης κατάστασης",
      }
    );
    reports.refresh();
    // Completing a task must also retire its reminder, so the reminder list is
    // refreshed from the same event rather than on the next launch.
    refreshCompletedKeys();
  };

  const handleSaveFinance: SaveFinance = async (item, change) => {
    try {
      await saveFinance(item, change);
    } catch (error) {
      void refreshStatus();
      throw error;
    }
    reports.refresh();
    if (change.kind === "collect" && change.complete) void refreshCompletedKeys();
    const messages = {
      amount: "Το ποσό αποθηκεύτηκε.",
      collect: "Η είσπραξη καταχωρίστηκε.",
      invoice: "Η έκδοση τιμολογίου καταχωρίστηκε.",
      correction: "Η διόρθωση αποθηκεύτηκε στο ιστορικό.",
    };
    toasts.success(messages[change.kind]);
    await refreshStatus().catch(() => toasts.error("Η αλλαγή αποθηκεύτηκε, αλλά η λίστα δεν ανανεώθηκε."));
  };

  // The form must distinguish a rejected save from a successful void action.
  const saveCatalogEntry = async (
    action: () => Promise<void>,
    messages: { success: string; failure: string }
  ) => (await toasts.run(async () => {
    await action();
    return true;
  }, messages)) === true;

  const handleTaskCreated = async (data: Pick<TaskType, "name" | "color" | "description">) => {
    return saveCatalogEntry(
      async () => {
        await createTask(data);
        handleRefresh();
      },
      { success: "Η εργασία προστέθηκε.", failure: "Αποτυχία προσθήκης εργασίας" }
    );
  };

  const handleTaskUpdated = async (id: number, data: Partial<TaskType>) => {
    return saveCatalogEntry(
      async () => {
        await updateTask(id, data);
        handleRefresh();
      },
      { success: "Η εργασία ενημερώθηκε.", failure: "Αποτυχία ενημέρωσης εργασίας" }
    );
  };

  const handleTaskDeleted = async (id: number) => {
    await toasts.run(
      async () => {
        await deleteTask(id);
        handleRefresh();
      },
      { success: "Η εργασία διαγράφηκε.", failure: "Αποτυχία διαγραφής εργασίας" }
    );
  };

  const handleProfessionCreated = async (data: {
    name: string;
    description?: string | null;
    color: string;
  }) => {
    return saveCatalogEntry(
      async () => {
        await createProfession(data);
      },
      { success: "Το επάγγελμα προστέθηκε.", failure: "Αποτυχία προσθήκης επαγγέλματος" }
    );
  };

  // A rename reaches the worklist: the row carries the profession's name, read
  // through the join, so the month's rows have to be re-read or they would keep
  // showing the old one until the month was navigated away from and back.
  const handleProfessionUpdated = async (
    id: number,
    data: Partial<Profession>
  ) => {
    return saveCatalogEntry(
      async () => {
        await updateProfession(id, data);
        void refreshStatus();
      },
      { success: "Το επάγγελμα ενημερώθηκε.", failure: "Αποτυχία ενημέρωσης επαγγέλματος" }
    );
  };

  // Deleting detaches the profession from its clients, so the client list is
  // stale too - and a client that lost its profession drops out of the
  // profession filter, which is a visible change to the worklist.
  const handleProfessionDeleted = async (id: number) => {
    await toasts.run(
      async () => {
        await deleteProfession(id);
        void refreshClients();
        void refreshStatus();
      },
      { success: "Το επάγγελμα διαγράφηκε.", failure: "Αποτυχία διαγραφής επαγγέλματος" }
    );
  };

  const summaryPanel = (
    <MonthlySummary
      summary={filters.summary}
      year={year}
      month={month}
      isFiltered={filters.isFiltered}
      totalTasks={filters.totalCount}
      onSelectClient={handleSelectClient}
      collapsible
      collapsibleProgress={compactLayout}
    />
  );
  const remindersPanel = completedKeys && (
    <Reminders
      today={today}
      assignments={assignments}
      completedKeys={completedKeys}
      onFocusClient={focusClientInWorklist}
      collapsible={compactLayout}
    />
  );

  if (dbLoading) {
    return <div className="app-loading">Φόρτωση βάσης δεδομένων...</div>;
  }

  if (dbError) {
    return <div className="app-error">Σφάλμα: {dbError}</div>;
  }

  if (!db) {
    return <div className="app-error">Δεν ήταν δυνατή η σύνδεση στη βάση δεδομένων</div>;
  }

  return (
    <div className="app">
      {migrationWarning && (
        <div className="migration-warning" role="alert">
          <strong>Προσοχή:</strong> {migrationWarning}
        </div>
      )}

      <div className={`app-shell ${effectiveSidebarCollapsed ? "sidebar-collapsed" : ""}`}>
        <aside className="app-sidebar">
          <div className="sidebar-brand" aria-label="Accountant Util">
            <div className="brand-main">
              <span className="brand-symbol" aria-hidden="true">A</span>
              <span className="brand-name">accountant<span>.util</span></span>
            </div>
          </div>

          <div className="sidebar-section-label">Χώρος εργασίας</div>
          <nav id="workspace-navigation" className="app-nav" aria-label="Κύριες λειτουργίες">
            <button
              className={activeView === "dashboard" ? "active" : ""}
              onClick={() => setActiveView("dashboard")}
              title="Κεντρική"
              aria-label="Κεντρική"
            >
              <NavIcon name="home" />
              <span className="nav-label">Κεντρική</span>
            </button>
            <button
              className={activeView === "tasks" ? "active" : ""}
              onClick={() => setActiveView("tasks")}
              title="Εργασίες"
              aria-label="Εργασίες"
            >
              <NavIcon name="tasks" />
              <span className="nav-label">Εργασίες</span>
            </button>
            <button
              className={activeView === "professions" ? "active" : ""}
              onClick={() => setActiveView("professions")}
              title="Επαγγέλματα"
              aria-label="Επαγγέλματα"
            >
              <NavIcon name="professions" />
              <span className="nav-label">Επαγγέλματα</span>
            </button>
            <button
              className={activeView === "reports" ? "active" : ""}
              onClick={() => setActiveView("reports")}
              title="Αναφορές"
              aria-label="Αναφορές"
            >
              <NavIcon name="reports" />
              <span className="nav-label">Αναφορές</span>
            </button>
          </nav>

          <div className="sidebar-spacer" />
          <button
            type="button"
            className="sidebar-toggle sidebar-bottom-toggle"
            onClick={() => handleSidebarCollapsedChange(!effectiveSidebarCollapsed)}
            aria-expanded={!effectiveSidebarCollapsed}
            aria-controls="workspace-navigation"
            aria-label={effectiveSidebarCollapsed ? "Άνοιγμα πλευρικού μενού" : "Σύμπτυξη πλευρικού μενού"}
            title={effectiveSidebarCollapsed ? "Άνοιγμα μενού" : "Σύμπτυξη μενού"}
          >
            <span aria-hidden="true">{effectiveSidebarCollapsed ? "›" : "‹"}</span>
          </button>
        </aside>

        <div className="app-frame">
          <header className="app-header">
            <div className="header-menus">
              <FileMenu
                reportScope={reportScope}
                summary={filters.summary}
                filters={filters.filters}
                clientOptions={clientOptions}
                taskOptions={taskOptions}
                onExportCsv={handleExportCsv}
                exporting={exporter.exporting}
                onBackup={handleBackup}
                onRestore={handleRestore}
                busy={backup.busy}
                onCheckUpdates={handleCheckUpdates}
                checkingUpdates={updater.phase === "checking"}
                lastUpdateAt={lastUpdateAt}
                backupArea={backup.area}
              />
              <SettingsMenu
                enabled={desktopNotifications && desktop.permission === "granted"}
                onChange={changeDesktopNotifications}
              />
            </div>

            <div className="app-header-bar">
              <div className="month-nav-group">
                <MonthPicker
                  year={year}
                  month={month}
                  onChange={(y, m) => setCurrentDate(new Date(y, m - 1, 1))}
                />
              </div>
            </div>
          </header>

          <main className="app-main">
        {activeView === "dashboard" && (
          <div className="dashboard">
            <div className="dashboard-content">
              <div className={`dashboard-left ${clientsCollapsed ? "collapsed" : ""}`}>
                <button
                  className="panel-collapse-toggle"
                  onClick={() => setClientsCollapsed((v) => !v)}
                  aria-expanded={!clientsCollapsed}
                  aria-controls="client-list-panel"
                  title={clientsCollapsed ? "Εμφάνιση πελατών" : "Απόκρυψη πελατών"}
                >
                  <span className="panel-collapse-caret" aria-hidden="true">
                    {clientsCollapsed ? "▸" : "▾"}
                  </span>
                  <span className="panel-collapse-label">Πελάτες</span>
                </button>

                {!clientsCollapsed && (
                  <ClientList
                    clients={filteredClients}
                    selectedClientId={selectedClientId}
                    onSelectClient={handleSelectClient}
                    onSearchChange={setSearchQuery}
                    searchQuery={searchQuery}
                    onCreate={handleClientCreated}
                    onOpenClient={handleOpenClient}
                    loading={clientsLoading}
                  />
                )}
              </div>

              {/* Compact windows put folded reference panels below the worklist
                  title; wider windows keep the existing reference column. */}
              <div className="dashboard-center">
                {statusError ? <p role="alert">{statusError} <button onClick={() => void refreshStatus().catch(() => {})}>Επανάληψη</button></p>
                  : statusLoading && !statuses.length ? <p role="status">Φόρτωση εργασιών…</p> : <MonthlyWorklist
                  key={year + "-" + month}
                  statuses={filters.filtered}
                  totalCount={filters.totalCount}
                  filters={filters.filters}
                  isFiltered={filters.isFiltered}
                  onFilterStatusChange={filters.setStatus}
                  onFilterClientSelect={filters.setClientId}
                  onFilterTaskSelect={filters.setTaskTypeId}
                  onFilterProfessionSelect={filters.setProfessionId}
                  clientOptions={clientOptions}
                  taskOptions={taskOptions}
                  professionOptions={professionOptions}
                  professionColors={professionColors}
                  onFilterReset={filters.reset}
                  year={year}
                  month={month}
                  onToggle={handleToggleStatus}
                  onSelectClient={handleSelectClient}
                  onOpenClient={handleOpenClient}
                  highlightClientId={highlightClientId}
                  onSaveFinance={handleSaveFinance}
                  onBilling={(id, name, action) => setBillingEntry({client: {id, name}, action})}
                  overview={compactLayout ? (
                    <div className="worklist-overview">
                      {summaryPanel}
                      {remindersPanel}
                    </div>
                  ) : undefined}
                />}
              </div>
              {!compactLayout && (
                <div className="dashboard-aside">
                  {remindersPanel}
                  {summaryPanel}
                </div>
              )}
            </div>
          </div>
        )}

        {activeView === "tasks" && (
          <TaskCatalog
            tasks={tasks}
            usage={taskUsage}
            onCreate={handleTaskCreated}
            onUpdate={handleTaskUpdated}
            onDelete={handleTaskDeleted}
            suggestColor={suggestColor}
          />
        )}

        {activeView === "professions" && (
          <ProfessionCatalog
            professions={professions}
            clientCounts={professionClientCounts}
            onCreate={handleProfessionCreated}
            onUpdate={handleProfessionUpdated}
            onDelete={handleProfessionDeleted}
            suggestColor={suggestProfessionColor}
          />
        )}

        {activeView === "reports" && (
          <ReportsView
            selectedClientId={reports.clientId} onClientChange={reports.setClientId}
            amountSort={reports.amountSort} cycleAmountSort={reports.cycleAmountSort}
            error={reports.error}
            onRetry={reports.refresh}
            clients={clients}
            basis={reports.basis}
            onBasisChange={reports.setBasis}
            invoicedUnpaid={reports.invoicedUnpaid}
            onInvoicedUnpaidChange={reports.setInvoicedUnpaid}
            groups={reports.groups}
            loading={reports.loading}
            year={year}
            month={month}
            period={reports.period}
            onPeriodChange={reports.setPeriod}
            customFrom={reports.customFrom}
            customTo={reports.customTo}
            onCustomRangeChange={reports.setCustomRange}
            isEmpty={reports.isEmpty}
          />
        )}
          </main>
        </div>
      </div>

      {billingEntry && db && <MonthlyBillingDialog key={billingEntry.client.id + "-" + billingEntry.action + "-" + year + "-" + month}
        {...billingEntry} db={db} year={year} month={month} close={() => setBillingEntry(null)} saved={() => {
          toasts.success(billingEntry.action === "invoice" ? "Καταχωρίστηκε το τιμολόγιο." : "Καταχωρίστηκε η είσπραξη.");
          setBillingEntry(null);
          reports.refresh();
          void refreshStatus().catch(() => toasts.error("Η καταχώριση αποθηκεύτηκε, αλλά η λίστα δεν ανανεώθηκε."));
        }} />}

      {/* Client detail lives in its own overlay so it never squeezes the
          dashboard columns. */}
      {showClientTab && selectedClient && (
        <div className="client-tab-overlay">
          <div
            className="client-tab-panel"
            role="dialog"
            aria-modal="true"
            aria-label={`Καρτέλα πελάτη ${selectedClient.name}`}
          >
            <ClientTab
              db={db}
              client={selectedClient}
              tasks={tasks}
              professions={professions}
              onClose={handleCloseClientTab}
              onUpdate={handleClientUpdated}
              onDelete={handleClientDeleted}
              onSaveClient={handleClientSaved}
            />
          </div>
        </div>
      )}

      {/* The window's own close button is one click from the month in progress
          and anything half-typed on a client, so it asks first. Renders nothing
          until a close is actually requested. */}
      <CloseGuard />
      {/* Offered rather than forced: the dialog only appears once a newer
          version has actually been found. onInstalled fires only where the
          update landed and the process survived - on Windows the installer
          takes the application with it, so there is nothing left to say. */}
      <UpdateDialog
        update={updater}
        onInstalled={() =>
          toasts.info("Η ενημέρωση εγκαταστάθηκε. Η εφαρμογή θα ανοίξει ξανά αυτόματα· αν δεν ανοίξει, ξεκινήστε την ξανά.")
        }
      />
      <Toaster toasts={toasts.toasts} onDismiss={toasts.dismiss} />
    </div>
  );
}

export default App;
