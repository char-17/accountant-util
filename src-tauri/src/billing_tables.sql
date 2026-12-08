CREATE TABLE billing_invoices (
    id TEXT PRIMARY KEY NOT NULL,
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
    reference TEXT NOT NULL CHECK (length(trim(reference)) > 0),
    issued TEXT NOT NULL,
    due TEXT CHECK (due IS NULL OR due >= issued),
    total INTEGER NOT NULL CHECK (total >= 0)
);
CREATE UNIQUE INDEX billing_reference ON billing_invoices(substr(issued,1,4), trim(reference) COLLATE NOCASE);
CREATE INDEX billing_client ON billing_invoices(client_id, issued);

CREATE TABLE billing_lines (
    invoice_id TEXT NOT NULL REFERENCES billing_invoices(id),
    status_id INTEGER UNIQUE REFERENCES monthly_task_status(id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    cents INTEGER NOT NULL CHECK (cents >= 0)
);
CREATE INDEX billing_lines_invoice ON billing_lines(invoice_id);
CREATE TABLE billing_receipts (
    id TEXT PRIMARY KEY NOT NULL,
    invoice_id TEXT NOT NULL REFERENCES billing_invoices(id),
    paid TEXT,
    cents INTEGER NOT NULL CHECK (cents > 0),
    method TEXT NOT NULL
);
CREATE INDEX billing_receipts_invoice ON billing_receipts(invoice_id, paid);
