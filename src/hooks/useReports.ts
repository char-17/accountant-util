import { useState, useEffect, useCallback, useMemo } from "react";
import type Database from "@tauri-apps/plugin-sql";
import type { ReportBasis, ReportClientGroup, ReportPeriod, ReportRange } from "../domain/types";
import { buildReport, normalizeCustomRange, monthsInRange, orderReportGroups, rangeForPeriod } from "../domain/report";
import type { AmountSort, ReportInput } from "../domain/report";
import * as statusRepo from "../persistence/statusRepo";

interface UseReportsResult {
  range: ReportRange;
  clientId: number | null;
  setClientId: (id: number | null) => void;
  amountSort: AmountSort;
  cycleAmountSort: () => void;
  basis: ReportBasis;
  setBasis: (basis: ReportBasis) => void;
  invoicedUnpaid: boolean;
  setInvoicedUnpaid: (value: boolean) => void;
  groups: ReportClientGroup[];
  loading: boolean;
  error: string;
  period: ReportPeriod;
  setPeriod: (period: ReportPeriod) => void;
  customFrom: number;
  customTo: number;
  setCustomRange: (from: number, to: number) => void;
  isEmpty: boolean;
  refresh: () => void;
}

/**
 * Loads the status rows of the chosen period and groups them for the report.
 *
 * The month range is resolved in the domain layer and only the resulting months
 * are queried, so a yearly report is one query and not twelve.
 */
export function useReports(db: Database | null, year: number, month: number, active: boolean): UseReportsResult {
  const [basis, setBasis] = useState<ReportBasis>("work");
  const [clientId, setClientId] = useState<number | null>(null);
  const [amountSort, setAmountSort] = useState<AmountSort>(null);
  const [invoicedUnpaid, setInvoicedUnpaid] = useState(false);
  const [period, setPeriod] = useState<ReportPeriod>("month");
  const [customFrom, setCustomFrom] = useState(month);
  const [customTo, setCustomTo] = useState(month);
  const [rows, setRows] = useState<ReportInput[]>([]);
  const [loadedKey, setLoadedKey] = useState("");
  const [loadedDb, setLoadedDb] = useState<Database | null>(null);
  const [error, setError] = useState("");
  // Bumped by refresh() so a reload can be triggered without changing the period.
  const [nonce, setNonce] = useState(0);

  const range = useMemo(() => {
    if (period === "custom") {
      return normalizeCustomRange(year, customFrom, customTo);
    }
    return rangeForPeriod(period, year, month);
  }, [period, year, month, customFrom, customTo]);

  const requestKey = `${range.year}:${range.fromMonth}:${range.toMonth}:${basis}:${invoicedUnpaid}:${nonce}`;
  const hasCurrentResult = db !== null && loadedDb === db && loadedKey === requestKey;

  useEffect(() => {
    if (!db || !active) return;
    let current = true;
    setError("");
    void statusRepo.getStatusInRange(db, range.year, range.fromMonth, range.toMonth, basis, invoicedUnpaid)
      .then(result => { if (current) { setRows(result); setLoadedDb(db); setLoadedKey(requestKey); } })
      .catch(() => {
        if (current) {
          setRows([]);
          setLoadedDb(db);
          setLoadedKey(requestKey);
          setError("Δεν φορτώθηκε η αναφορά. Δοκιμάστε ξανά.");
        }
      });
    return () => { current = false; };
  }, [db, active, range.year, range.fromMonth, range.toMonth, basis, invoicedUnpaid, nonce, requestKey]);

  const setCustomRange = useCallback((from: number, to: number) => {
    setCustomFrom(from);
    setCustomTo(to);
  }, []);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  const groups = useMemo(() => {
    if (!hasCurrentResult) return [];
    const selected = clientId === null ? rows : rows.filter(row => row.clientId === clientId);
    return orderReportGroups(buildReport(selected), basis, amountSort);
  }, [hasCurrentResult, rows, clientId, basis, amountSort]);

  return {
    range, clientId, setClientId, amountSort,
    cycleAmountSort: () => setAmountSort(value => value === null ? "asc" : value === "asc" ? "desc" : null),
    basis, setBasis, invoicedUnpaid, setInvoicedUnpaid,
    groups,
    loading: Boolean(db && active && !hasCurrentResult),
    error: hasCurrentResult ? error : "",
    period,
    setPeriod,
    customFrom,
    customTo,
    setCustomRange,
    isEmpty: hasCurrentResult && rows.length === 0,
    refresh,
  };
}

/** Months covered by the current period; used by the header for its own count. */
export function reportMonthCount(
  period: ReportPeriod,
  month: number,
  customFrom: number,
  customTo: number
): number {
  const range =
    period === "custom"
      ? {
          year: 0,
          fromMonth: Math.min(customFrom, customTo),
          toMonth: Math.max(customFrom, customTo),
        }
      : rangeForPeriod(period, 0, month);
  return monthsInRange(range).length;
}
