import type Database from "@tauri-apps/plugin-sql";
import type { BillingService, MonthInvoice, OpenInvoice } from "../domain/billing";
import type { ReportInput } from "../domain/report";
import { isCalendarDate } from "../domain/dates";
import { localDate } from "../domain/taskFinance";

export async function getBillableServices(db: Database, client: number, year: number, month: number) {
  return db.select<BillingService[]>(`SELECT m.id, t.name, m.amount, m.is_paid AS isPaid
    FROM monthly_task_status m JOIN task_types t ON t.id=m.task_type_id
    WHERE m.client_id=$1 AND m.year=$2 AND m.month=$3 AND m.status='completed' AND m.is_invoiced=0
      AND NOT EXISTS (SELECT 1 FROM billing_lines l WHERE l.status_id=m.id)
    ORDER BY t.name, m.id`, [client, year, month]);
}

const DOCUMENTS = `WITH documents AS (
  SELECT i.id, i.client_id AS client, i.reference, i.issued, i.total, NULL AS legacyId,
    (SELECT group_concat(label, ', ') FROM billing_lines WHERE invoice_id=i.id) AS services
  FROM billing_invoices i
  UNION ALL
  SELECT 'legacy-'||m.id, m.client_id, t.name, substr(m.invoiced_at,1,10), round(m.amount*100), m.id, NULL
  FROM monthly_task_status m JOIN task_types t ON t.id=m.task_type_id
  WHERE m.is_invoiced=1 AND NOT EXISTS (SELECT 1 FROM billing_lines l WHERE l.status_id=m.id)
), receipts AS (
  SELECT r.id, i.client_id AS client, i.id AS invoice, i.reference, r.paid, r.cents, r.method
  FROM billing_receipts r JOIN billing_invoices i ON i.id=r.invoice_id
  UNION ALL
  SELECT 'payment-'||m.id, m.client_id, 'legacy-'||m.id, t.name, substr(m.paid_at,1,10), round(m.amount*100), NULL
  FROM monthly_task_status m JOIN task_types t ON t.id=m.task_type_id
  WHERE m.is_paid=1 AND NOT EXISTS (SELECT 1 FROM billing_lines l WHERE l.status_id=m.id)
)`;

export async function getOpenInvoices(db: Database, client: number) {
  return db.select<OpenInvoice[]>(`${DOCUMENTS}
    SELECT * FROM (SELECT d.id,d.legacyId,d.reference,d.issued,
      d.total-coalesce((SELECT sum(r.cents) FROM receipts r WHERE r.invoice=d.id),0) AS remaining
      FROM documents d WHERE d.client=$1 AND d.issued IS NOT NULL)
    WHERE remaining>0 ORDER BY issued,reference`, [client]);
}

function validCents(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

export async function registerMonthInvoice(db: Database, invoice: MonthInvoice) {
  const { id, client, year, month, reference, issued, total, items, payment, method } = invoice;
  if (!reference.trim() || !isCalendarDate(issued) || issued > localDate() || !validCents(total) ||
      !total || !validCents(payment) || payment > total || !items.length ||
      items.some(line => line.fee !== null && !validCents(line.fee))) {
    throw Error("Ελέγξτε τις υπηρεσίες, την ημερομηνία και τα ποσά του τιμολογίου.");
  }
  const itemized = items.reduce((sum, line) => sum + (line.fee ?? 0), 0);
  if (itemized > total || (items.every(line => line.fee !== null) && itemized !== total)) {
    throw Error("Ελέγξτε το άθροισμα των αναλυτικών αμοιβών και τη συνολική αμοιβή.");
  }
  try {
    await db.execute(`INSERT INTO bill_month(id,client,year,month,reference,issued,total,items,payment,method)
      VALUES ($1,$2,$3,$4,$5,$6,CAST($7 AS INTEGER),$8,CAST($9 AS INTEGER),$10)`,
      [id, client, year, month, reference.trim(), issued, total, JSON.stringify(items), payment, method]);
  } catch (error) {
    if (String(error).includes("billing_reference")) throw Error("Η σειρά και ο αριθμός υπάρχουν ήδη στο ίδιο έτος.");
    throw error;
  }
}

export async function registerPayment(db: Database, id: string, client: number, invoice: OpenInvoice,
  paid: string, cents: number, method: string) {
  if (!validCents(cents) || !cents || cents > invoice.remaining || !method.trim() ||
      !isCalendarDate(paid) || paid < invoice.issued || paid > localDate()) {
    throw Error("Ελέγξτε το ποσό και την ημερομηνία της είσπραξης.");
  }
  await db.execute(`INSERT INTO collect_invoice(id,invoice_id,legacy_id,client,paid,cents,method)
    VALUES ($1,$2,$3,$4,$5,CAST($6 AS INTEGER),$7)`, [id, invoice.id, invoice.legacyId, client, paid, cents, method]);
}

export async function getFinancialReport(db: Database, basis: "invoices" | "payments" | "balances", start: string, end: string) {
  const balances = `SELECT d.*, d.total-coalesce((SELECT sum(r.cents) FROM receipts r
    WHERE r.invoice=d.id AND (r.paid<=$2 OR (r.paid IS NULL AND $2 >= $3))),0) AS outstanding
    FROM documents d WHERE d.issued<=$2`;
  const sources = {
    invoices: `SELECT id,client,reference,services AS detail,issued AS day,total AS cents FROM documents WHERE issued BETWEEN $1 AND $2`,
    payments: `SELECT id,client,reference,method AS detail,paid AS day,cents FROM receipts WHERE paid BETWEEN $1 AND $2`,
    balances: `SELECT id,client,reference,services AS detail,issued AS day,outstanding AS cents FROM (${balances}) WHERE outstanding>0`,
  };
  const payment = basis === "payments";
  const args = basis === "balances" ? [start, end, localDate()] : [start,end];
  // Keep numbered bind parameters in positional order for the desktop SQLite driver.
  const window = basis === "balances" ? "SELECT $1 AS start,$2 AS end,$3 AS today" : "SELECT $1 AS start,$2 AS end";
  return db.select<ReportInput[]>(`${DOCUMENTS}, report_window AS (${window})
    SELECT e.id,c.id AS clientId,c.name AS clientName,
      e.reference || CASE WHEN e.detail IS NULL THEN '' ELSE ' · '||e.detail END AS taskName,
      '#8B9DAD' AS taskColor, cast(substr(e.day,1,4) AS integer) AS year,
      cast(substr(e.day,6,2) AS integer) AS month, e.cents/100.0 AS amount,
      ${payment ? "1 AS isPaid,0 AS isInvoiced,e.day AS paidAt,NULL AS invoicedAt"
                 : "0 AS isPaid,1 AS isInvoiced,NULL AS paidAt,e.day AS invoicedAt"}
    FROM (${sources[basis]}) e JOIN clients c ON c.id=e.client
    WHERE (SELECT start<=end FROM report_window) ORDER BY c.name,e.day,e.reference,e.id`, args);
}
