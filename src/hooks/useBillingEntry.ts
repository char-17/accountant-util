import { useEffect, useState } from "react";
import type Database from "@tauri-apps/plugin-sql";
import type { BillingAction, BillingService, MonthInvoice, OpenInvoice } from "../domain/billing";
import { getBillableServices, getOpenInvoices, registerMonthInvoice, registerPayment } from "../persistence/billingRepo";

interface EntryData { services: BillingService[]; invoices: OpenInvoice[] }

export function useBillingEntry(db: Database, action: BillingAction, client: number, year: number, month: number) {
  const [data, setData] = useState<EntryData | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const result = action === "invoice"
      ? getBillableServices(db, client, year, month).then(services => ({services, invoices: []}))
      : getOpenInvoices(db, client).then(invoices => ({services: [], invoices}));
    void result.then(data => { if (current) setData(data); })
      .catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [db, action, client, year, month]);

  return {
    data, error,
    invoice: (draft: MonthInvoice) => registerMonthInvoice(db, draft),
    receipt: (id: string, invoice: OpenInvoice, paid: string, cents: number, method: string) =>
      registerPayment(db, id, client, invoice, paid, cents, method),
  };
}
