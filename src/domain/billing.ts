export type BillingAction = "invoice" | "receipt";
export interface BillingService {
  id: number;
  name: string;
  amount: number | null;
  isPaid: number;
}
export interface OpenInvoice {
  id: string;
  reference: string;
  issued: string;
  remaining: number;
  legacyId: number | null;
}
export interface InvoiceLine {
  id: number;
  before: number | null;
  wasPaid: number;
  fee: number | null;
}
export interface MonthInvoice {
  id: string;
  client: number;
  year: number;
  month: number;
  reference: string;
  issued: string;
  total: number;
  items: InvoiceLine[];
  payment: number;
  method: string;
}
