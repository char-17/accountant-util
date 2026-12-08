-- The v3 prototype used the same three ledger tables. Replace only its write interface.
DROP VIEW IF EXISTS register_invoice;
DROP VIEW IF EXISTS register_receipt;
DROP VIEW IF EXISTS bill_month;
DROP VIEW IF EXISTS collect_invoice;
DROP TRIGGER IF EXISTS settle_billing_services;

CREATE VIEW bill_month AS SELECT NULL AS id, NULL AS client, NULL AS year, NULL AS month,
  NULL AS reference, NULL AS issued, NULL AS total, NULL AS items, NULL AS payment, NULL AS method;

CREATE TRIGGER bill_month_write INSTEAD OF INSERT ON bill_month BEGIN
  SELECT CASE WHEN typeof(NEW.total) <> 'integer' OR NEW.total <= 0
    OR typeof(NEW.payment) <> 'integer' OR NEW.payment < 0 OR trim(NEW.reference) = ''
    OR json_array_length(NEW.items) = 0 OR EXISTS (
      SELECT 1 FROM json_each(NEW.items) j
      LEFT JOIN monthly_task_status m ON m.id = json_extract(j.value,'$.id')
      WHERE m.id IS NULL OR m.client_id <> NEW.client OR m.year <> NEW.year OR m.month <> NEW.month
        OR m.status <> 'completed' OR m.is_invoiced <> 0
        OR m.amount IS NOT json_extract(j.value,'$.before')
        OR m.is_paid <> json_extract(j.value,'$.wasPaid')
        OR json_type(j.value,'$.fee') NOT IN ('integer','null') OR json_extract(j.value,'$.fee') < 0
        OR (m.is_paid = 1 AND (m.amount IS NULL OR round(m.amount * 100) IS NOT json_extract(j.value,'$.fee')))
        OR EXISTS (SELECT 1 FROM billing_lines l WHERE l.status_id = m.id)
    ) THEN RAISE(ABORT,'Ελέγξτε ξανά τις επιλεγμένες εργασίες και τα ποσά.') END;
  SELECT CASE WHEN sum(json_extract(value,'$.fee')) > NEW.total
    OR (count(json_extract(value,'$.fee')) = count(*) AND sum(json_extract(value,'$.fee')) <> NEW.total)
    THEN RAISE(ABORT,'Ελέγξτε το άθροισμα των αναλυτικών αμοιβών και τη συνολική αμοιβή.') END
    FROM json_each(NEW.items);
  INSERT INTO billing_invoices(id, client_id, reference, issued, total)
    VALUES(NEW.id, NEW.client, trim(NEW.reference), NEW.issued, NEW.total);
  INSERT INTO billing_lines(invoice_id,status_id,label,year,month,cents)
    SELECT NEW.id, m.id, t.name, m.year, m.month, coalesce(json_extract(j.value,'$.fee'),0)
    FROM json_each(NEW.items) j JOIN monthly_task_status m ON m.id=json_extract(j.value,'$.id')
    JOIN task_types t ON t.id=m.task_type_id;
  INSERT INTO billing_receipts(id,invoice_id,paid,cents,method)
    SELECT NEW.id||':'||m.id, NEW.id, substr(m.paid_at,1,10), l.cents, 'Προηγούμενη καταχώριση'
    FROM billing_lines l JOIN monthly_task_status m ON m.id=l.status_id
    WHERE l.invoice_id=NEW.id AND m.is_paid=1 AND l.cents>0;
  SELECT CASE WHEN NEW.payment + (SELECT coalesce(sum(cents),0) FROM billing_receipts WHERE invoice_id=NEW.id) > NEW.total
    THEN RAISE(ABORT,'Οι εισπράξεις υπερβαίνουν το πληρωτέο ποσό.') END;
  INSERT INTO billing_receipts(id,invoice_id,paid,cents,method)
    SELECT NEW.id||':initial', NEW.id, NEW.issued, NEW.payment, NEW.method WHERE NEW.payment>0;
  UPDATE monthly_task_status SET is_invoiced=1, invoiced_at=NEW.issued,
    amount=(SELECT json_extract(value,'$.fee')/100.0 FROM json_each(NEW.items) WHERE json_extract(value,'$.id')=monthly_task_status.id)
    WHERE id IN (SELECT status_id FROM billing_lines WHERE invoice_id=NEW.id);
END;

-- An older single-service invoice acquires a ledger entry on its first partial payment.
CREATE VIEW collect_invoice AS SELECT NULL AS id, NULL AS invoice_id, NULL AS legacy_id,
  NULL AS client, NULL AS paid, NULL AS cents, NULL AS method;
CREATE TRIGGER collect_invoice_write INSTEAD OF INSERT ON collect_invoice BEGIN
  INSERT INTO billing_invoices(id,client_id,reference,issued,total)
    SELECT NEW.invoice_id,m.client_id,'Παλαιά καταχώριση #'||m.id,substr(m.invoiced_at,1,10),round(m.amount*100)
    FROM monthly_task_status m WHERE m.id=NEW.legacy_id AND m.client_id=NEW.client AND m.is_invoiced=1 AND m.is_paid=0
      AND m.amount>0 AND m.invoiced_at IS NOT NULL AND NEW.invoice_id='legacy-'||m.id
      AND NOT EXISTS (SELECT 1 FROM billing_lines WHERE status_id=m.id);
  INSERT INTO billing_lines(invoice_id,status_id,label,year,month,cents)
    SELECT i.id,m.id,t.name,m.year,m.month,i.total FROM monthly_task_status m JOIN task_types t ON t.id=m.task_type_id
    JOIN billing_invoices i ON i.id='legacy-'||m.id
    WHERE m.id=NEW.legacy_id AND i.id=NEW.invoice_id AND NOT EXISTS (SELECT 1 FROM billing_lines WHERE status_id=m.id);
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM billing_invoices i WHERE i.id=NEW.invoice_id AND i.client_id=NEW.client AND NEW.paid>=i.issued
      AND typeof(NEW.cents)='integer' AND NEW.cents>0 AND length(trim(NEW.method))>0
      AND NEW.cents<=i.total-coalesce((SELECT sum(cents) FROM billing_receipts WHERE invoice_id=i.id),0)
  ) THEN RAISE(ABORT,'Ελέγξτε την ημερομηνία και το διαθέσιμο υπόλοιπο του τιμολογίου.') END;
  INSERT INTO billing_receipts VALUES(NEW.id,NEW.invoice_id,NEW.paid,NEW.cents,NEW.method);
END;

CREATE TRIGGER settle_billing_services AFTER INSERT ON billing_receipts
WHEN (SELECT total FROM billing_invoices WHERE id=NEW.invoice_id) =
     (SELECT sum(cents) FROM billing_receipts WHERE invoice_id=NEW.invoice_id)
BEGIN
  UPDATE monthly_task_status SET is_paid=1,
    paid_at=(SELECT max(paid) FROM billing_receipts WHERE invoice_id=NEW.invoice_id)
    WHERE is_paid=0 AND id IN (SELECT status_id FROM billing_lines WHERE invoice_id=NEW.invoice_id);
END;
