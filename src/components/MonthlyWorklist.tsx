import { displayDate, greekDateOptions } from "../domain/dates";
import type { BillingAction } from "../domain/billing";
import { useState } from "react";
import type { SaveFinance } from "../domain/taskFinance";
import type { ReactNode } from "react";
import type { MonthlyStatusWithDetails } from "../domain/types";
import { PERIODICITY_LABELS } from "../domain/recurrence";
import type { WorklistFilters } from "../domain/worklist";
import { WorklistFiltersBar } from "./WorklistFiltersBar";
import { TaskPaymentRow } from "./TaskPaymentRow";
import { useDialogA11y } from "../hooks/useDialogA11y";

interface MonthlyWorklistProps {
  /** Collapsible reference panels below the heading and above the filters. */
  overview?: ReactNode;
  /** Already filtered; the component does not re-apply the filters. */
  statuses: MonthlyStatusWithDetails[];
  /** Unfiltered count, so the empty state can tell "nothing due" from "nothing matched". */
  totalCount: number;
  filters: WorklistFilters;
  isFiltered: boolean;
  onFilterStatusChange: (value: WorklistFilters["status"]) => void;
  onFilterClientSelect: (id: number | null) => void;
  onFilterTaskSelect: (id: number | null) => void;
  onFilterProfessionSelect?: (id: number | null) => void;
  clientOptions: Array<{ id: number; name: string }>;
  taskOptions: Array<{ id: number; name: string }>;
  professionOptions?: Array<{ id: number; name: string }>;
  /** Swatches shown beside each profession in the picker. */
  professionColors?: Record<number, string>;
  onFilterReset: () => void;
  year: number;
  month: number;
  onToggle: (clientId: number, taskTypeId: number, completed: boolean) => Promise<void>;
  /** Single click: narrows the list to this client. */
  onSelectClient: (clientId: number) => void;
  /** Double click: opens the full client tab. */
  onOpenClient: (clientId: number) => void;
  /** Client to pulse, so an incoming reminder can point at the right card. */
  highlightClientId?: number | null;
  onSaveFinance: SaveFinance;
  onBilling: (id: number, name: string, action: BillingAction) => void;
}

/** The change awaiting the user's confirmation. */
interface PendingChange {  clientId: number;
  taskTypeId: number;
  clientName: string;
  taskName: string;
  taskColor: string;
  completed: boolean;
  wasCompleted: boolean;
}

function measureHeading(header: HTMLDivElement | null) {
  if (!header || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    header.parentElement?.style.setProperty("--worklist-heading-height", `${header.offsetHeight}px`);
  });
  observer.observe(header);
  return () => observer.disconnect();
}

/**
 * Lists every task due this month with a checkbox, so the accountant can
 * actually complete work. Toggling asks for confirmation first, in both
 * directions, because it changes the monthly counters.
 */
export function MonthlyWorklist({
  overview,
  statuses,
  totalCount,
  filters,
  isFiltered,
  onFilterStatusChange,
  onFilterClientSelect,
  onFilterTaskSelect,
  onFilterProfessionSelect,
  clientOptions,
  taskOptions,
  professionOptions = [],
  professionColors,
  onFilterReset,
  year,
  month,
  onToggle,
  onSelectClient,
  onOpenClient,
  highlightClientId,
  onSaveFinance,
  onBilling,
}: MonthlyWorklistProps) {
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [saving, setSaving] = useState(false);
  const confirmDialogRef = useDialogA11y<HTMLDivElement>(Boolean(pending), () => {
    if (!saving) setPending(null);
  });

  function requestToggle(item: MonthlyStatusWithDetails) {
    setPending({
      clientId: item.clientId,
      taskTypeId: item.taskTypeId,
      clientName: item.clientName,
      taskName: item.taskName,
      taskColor: item.taskColor,
      completed: item.status !== "completed",
      wasCompleted: item.status === "completed",
    });
  }

  async function confirmToggle() {
    if (!pending) return;
    setSaving(true);
    try {
      await onToggle(pending.clientId, pending.taskTypeId, pending.completed);
      setPending(null);
    } finally {
      setSaving(false);
    }
  }

  const filterBar = (
    <WorklistFiltersBar
      filters={filters}
      onStatusChange={onFilterStatusChange}
      onClientSelect={onFilterClientSelect}
      onTaskSelect={onFilterTaskSelect}
      onProfessionSelect={onFilterProfessionSelect ?? (() => {})}
      clientOptions={clientOptions}
      taskOptions={taskOptions}
      professionOptions={professionOptions}
      professionColors={professionColors}
      onReset={onFilterReset}
      isFiltered={isFiltered}
      shownCount={statuses.length}
      totalCount={totalCount}
    />
  );

  function billingActions(id: number, name: string) {
    return <div className="worklist-billing-actions">
      <button type="button" className="btn-secondary" onClick={() => onBilling(id, name, "invoice")}>Τιμολόγηση μήνα</button>
      <button type="button" className="btn-secondary" onClick={() => onBilling(id, name, "receipt")}>Νέα είσπραξη</button>
    </div>;
  }
  const filteredClient = clientOptions.find(client => client.id === filters.clientId);

  if (statuses.length === 0) {
    // Distinguish "the month is genuinely empty" from "the filters excluded
    // everything", which is a different situation for the user.
    return (
      <div className="worklist">
        <div className="worklist-sticky-header" ref={measureHeading}>
          <h3 className="section-heading">
            Εργασίες <span className="worklist-period">{month}/{year}</span>
          </h3>
          {overview}
          {isFiltered && filterBar}
        </div>
        {filteredClient && billingActions(filteredClient.id, filteredClient.name)}
        {isFiltered ? (
          <>
            <p className="empty-message">
              Καμία εργασία δεν ταιριάζει με τα φίλτρα.{" "}
              <button className="link-button" onClick={onFilterReset}>
                Καθαρισμός φίλτρων
              </button>
            </p>
          </>
        ) : (
          <p className="empty-message">
            Δεν υπάρχουν εργασίες για αυτόν τον μήνα. Ανοίξτε έναν πελάτη και
            αναθέστε του εργασία.
          </p>
        )}
      </div>
    );
  }

  // Group by client so the list reads like a real monthly checklist.
  const byClient = new Map<number, { name: string; items: MonthlyStatusWithDetails[] }>();
  for (const s of statuses) {
    if (!byClient.has(s.clientId)) {
      byClient.set(s.clientId, { name: s.clientName, items: [] });
    }
    byClient.get(s.clientId)!.items.push(s);
  }

  return (
    <div className="worklist">
      <div className="worklist-sticky-header" ref={measureHeading}>
        <h3 className="section-heading">
          Εργασίες <span className="worklist-period">{month}/{year}</span>
        </h3>
        {overview}
        {filterBar}
      </div>

      <div className="worklist-clients">
        {[...byClient.entries()].map(([clientId, group], index) => {
          const done = group.items.filter((i) => i.status === "completed").length;
          const allDone = done === group.items.length;
          const highlighted = highlightClientId === clientId;

          return (
            <div
              key={clientId}
              className={`worklist-client ${index % 2 === 0 ? "alt" : ""} ${
                highlighted ? "highlight" : ""
              }`}
            >
              {/* The name is a button, so it is reachable by keyboard and on
                  touch. A double click also opens the tab, for the mouse. */}
              <div className="worklist-client-heading">
                <button
                  className="worklist-client-name"
                  onClick={() => onSelectClient(clientId)}
                  onDoubleClick={() => onOpenClient(clientId)}
                  onKeyDown={event => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      onOpenClient(clientId);
                    }
                  }}
                  aria-keyshortcuts="Enter"
                  title="Επιλογή πελάτη · Enter ή διπλό κλικ για άνοιγμα καρτέλας"
                >
                  {group.name}
                  <span className={`worklist-count ${allDone ? "done" : ""}`}>
                    {done}/{group.items.length}
                  </span>
                </button>
                {billingActions(clientId, group.name)}
              </div>
              <ul className="worklist-items">
                {group.items.map((item) => (
                  <li
                    key={item.id}
                    className={`worklist-item ${item.status === "completed" ? "done" : ""}`}
                  >
                    <div className="worklist-item-header">
                      <label className="worklist-item-main">
                        <input
                          type="checkbox"
                          checked={item.status === "completed"}
                          // Ask first; the parent only sees a confirmed change.
                          onChange={() => requestToggle(item)}
                        />
                        <span
                          className="task-color-dot"
                          style={{ backgroundColor: item.taskColor }}
                          aria-hidden="true"
                        />
                        <span className="worklist-task-heading">
                          <span className="worklist-task-name">{item.taskName}</span>
                          {item.dueOn ? (
                            <span className="worklist-task-deadline">
                              Προθεσμία <time dateTime={item.dueOn}>{displayDate(item.dueOn)}</time>
                            </span>
                          ) : (
                            <span className="worklist-task-deadline">Χωρίς προσεχή προθεσμία</span>
                          )}
                        </span>
                      </label>

                      <div className="worklist-item-meta">
                        {item.completedAt && (
                          <span className="worklist-completed-at">
                            Ολοκληρώθηκε {new Date(item.completedAt).toLocaleDateString("el-GR", greekDateOptions)}
                          </span>
                        )}
                        <span className={`worklist-periodicity ${item.periodicity}`}>
                          {PERIODICITY_LABELS[item.periodicity]}
                        </span>
                      </div>
                    </div>

                    <TaskPaymentRow
                      item={item}
                      onSave={onSaveFinance}
                    />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      {pending && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={(event) => event.target === event.currentTarget && !saving && setPending(null)}
        >
          <div
            className="modal"
            ref={confirmDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="worklist-confirm-title"
          >
            <h3 id="worklist-confirm-title">
              {pending.completed ? "Επιβεβαίωση ολοκλήρωσης" : "Επιβεβαίωση αλλαγής"}
            </h3>

            <div className="confirm-task">
              <span
                className="task-color-dot"
                style={{ backgroundColor: pending.taskColor }}
                aria-hidden="true"
              />
              <div>
                <span className="confirm-client">{pending.clientName}</span>
                <span className="confirm-task-name">{pending.taskName}</span>
              </div>
            </div>

            <p>
              {pending.completed ? (
                <>
                  Θα σημειωθεί ως <strong>ολοκληρωμένη</strong> για τον μήνα{" "}
                  {month}/{year};
                </>
              ) : (
                <>
                  Θα επανέλθει σε <strong>εκκρεμή</strong>. Η ημερομηνία ολοκλήρωσης
                  θα αφαιρεθεί για τον μήνα {month}/{year};
                </>
              )}
            </p>

            <div className="form-actions">
              <button
                className={pending.completed ? "btn-primary" : "btn-warning"}
                onClick={confirmToggle}
                disabled={saving}
              >
                {saving
                  ? "Αποθήκευση..."
                  : pending.completed
                    ? "Ναι, ολοκληρώθηκε"
                    : "Ναι, επανήλθε"}
              </button>
              <button
                className="btn-secondary"
                onClick={() => setPending(null)}
                disabled={saving}
              >
                Άκυρο
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
