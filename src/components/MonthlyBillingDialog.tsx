import { useRef, useState, type FormEvent } from "react";
import type Database from "@tauri-apps/plugin-sql";
import type { BillingAction, BillingService, OpenInvoice } from "../domain/billing";
import { displayDate } from "../domain/dates";
import { formatAmount, parseAmount } from "../domain/money";
import { localDate } from "../domain/taskFinance";
import { useBillingEntry } from "../hooks/useBillingEntry";
import { useDialogA11y } from "../hooks/useDialogA11y";

interface MonthlyBillingDialogProps {
  db: Database;
  action: BillingAction;
  client: {id: number; name: string};
  year: number;
  month: number;
  close: () => void;
  saved: () => void;
}

export function MonthlyBillingDialog({db, action, client, year, month, close, saved}: MonthlyBillingDialogProps) {
  const billing = useBillingEntry(db, action, client.id, year, month);
  const [busy, setBusy] = useState(false);
  const ref = useDialogA11y<HTMLDivElement>(true, () => { if (!busy) close(); });
  const issuing = action === "invoice";
  const empty = billing.data && !(issuing ? billing.data.services : billing.data.invoices).length;
  return <div className="modal-backdrop">
    <div className="modal monthly-billing" ref={ref} role="dialog" aria-modal="true" aria-labelledby="billing-title" tabIndex={-1}>
      <h3 id="billing-title">{issuing ? "Τιμολόγηση μήνα" : "Νέα είσπραξη"}</h3>
      <p>{client.name}{issuing && " · " + month + "/" + year}</p>
      {billing.error && <p role="alert">{billing.error}</p>}
      {!billing.data && !billing.error && <p role="status">Φόρτωση…</p>}
      {empty && <p>{issuing ? "Δεν υπάρχουν ολοκληρωμένες, ατιμολόγητες εργασίες για αυτόν τον μήνα."
        : "Δεν υπάρχουν ανοιχτά τιμολόγια με καταχωρισμένο ποσό και ημερομηνία."}</p>}
      {billing.data && !empty
        ? <BillingForm {...{billing, client, action, year, month, busy, setBusy, close, saved}} {...billing.data}/>
        : <button className="btn-secondary" onClick={close}>Κλείσιμο</button>}
    </div>
  </div>;
}

interface BillingFormProps extends Omit<MonthlyBillingDialogProps, "db"> {
  services: BillingService[];
  invoices: OpenInvoice[];
  billing: ReturnType<typeof useBillingEntry>;
  busy: boolean;
  setBusy: (value: boolean) => void;
}

function cents(text: string) {
  const parsed = parseAmount(text);
  if (parsed === null) throw Error("Συμπληρώστε έγκυρο ποσό σε ευρώ.");
  return Math.round(parsed * 100);
}

function BillingForm({services, invoices, billing, client, action, year, month, busy, setBusy, close, saved}: BillingFormProps) {
  const issuing = action === "invoice";
  const [selected, setSelected] = useState(() => new Set(services.map(service => service.id)));
  const [fees, setFees] = useState<Record<number,string>>(() =>
    Object.fromEntries(services.map(service => [service.id, String(service.amount ?? "")])));
  const [invoiceId, setInvoiceId] = useState(invoices[0]?.id ?? "");
  const invoice = invoices.find(item => item.id === invoiceId);
  const [reference, setReference] = useState("");
  const [total, setTotal] = useState("");
  const [payment, setPayment] = useState("");
  const [date, setDate] = useState(localDate);
  const [method, setMethod] = useState("Τραπεζική μεταφορά");
  const [error, setError] = useState("");
  const [requestId] = useState(() => crypto.randomUUID());
  const submitting = useRef(false);
  const chosen = services.filter(service => selected.has(service.id));
  const allSelected = selected.size === services.length;
  const previousPayments = chosen.reduce((sum, service) =>
    sum + (service.isPaid ? Math.round((service.amount ?? 0) * 100) : 0), 0);

  function toggle(id: number) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (issuing) {
        const items = chosen.map(service => ({
          id: service.id, before: service.amount, wasPaid: Number(service.isPaid),
          fee: fees[service.id].trim() ? cents(fees[service.id]) : null,
        }));
        await billing.invoice({id: requestId, client: client.id, year, month, reference, issued: date,
          total: cents(total), payment: payment.trim() ? cents(payment) : 0, items, method});
      } else if (invoice) {
        await billing.receipt(requestId, invoice, date, cents(payment), method);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      submitting.current = false;
      setBusy(false);
      return;
    }
    saved();
  }

  return <form onSubmit={submit}><fieldset disabled={busy}>
    {issuing ? <>
      <div className="billing-selection">
        <strong>Εργασίες ({selected.size}/{services.length})</strong>
        <button type="button" className="btn-secondary" disabled={allSelected}
          onClick={() => setSelected(new Set(services.map(service => service.id)))}>Επιλογή όλων</button>
        <button type="button" className="link-button" disabled={!selected.size}
          onClick={() => setSelected(new Set())}>Αποεπιλογή όλων</button>
      </div>
      <div className="billing-services">{services.map(service =>
        <label key={service.id}><input type="checkbox" aria-label={service.name} checked={selected.has(service.id)}
          onChange={() => toggle(service.id)}/>{service.name}</label>)}</div>
      {selected.size > 0 && <details><summary>Αναλυτικές αμοιβές (προαιρετικά)</summary>
        {chosen.map(service => <label key={service.id}>{service.name}
          <input aria-label={"Αμοιβή για " + service.name} inputMode="decimal" readOnly={Boolean(service.isPaid)}
            value={fees[service.id]} onChange={event => setFees({...fees, [service.id]: event.target.value})}/>
        </label>)}
      </details>}
      <label>Συνολική αμοιβή (€)<input aria-label="Συνολική αμοιβή (€)" inputMode="decimal" required
        value={total} onChange={event => setTotal(event.target.value)}/></label>
      <label>Σειρά και αριθμός παραστατικού<input aria-label="Σειρά και αριθμός παραστατικού" required
        value={reference} onChange={event => setReference(event.target.value)} placeholder="π.χ. ΤΠΥ-128"/></label>
      {previousPayments > 0 && <p>Ήδη εισπραχθέντα για τις επιλεγμένες εργασίες · {formatAmount(previousPayments/100)} €</p>}
    </> : <label>Ανοιχτό τιμολόγιο<select aria-label="Ανοιχτό τιμολόγιο" value={invoiceId}
      onChange={event => { setInvoiceId(event.target.value); setPayment(""); }}>
      {invoices.map(item => <option key={item.id} value={item.id}>
        {item.reference} · {displayDate(item.issued)} · υπόλοιπο {formatAmount(item.remaining/100)} €
      </option>)}
    </select></label>}
    <label>{issuing ? "Ημερομηνία έκδοσης" : "Ημερομηνία είσπραξης"}
      <input aria-label={issuing ? "Ημερομηνία έκδοσης" : "Ημερομηνία είσπραξης"} type="date"
        required min={invoice?.issued} max={localDate()} value={date} onChange={event => setDate(event.target.value)}/>
    </label>
    <label>{issuing ? "Είσπραξη τώρα (€)" : "Ποσό είσπραξης (€)"}
      <input aria-label={issuing ? "Είσπραξη τώρα (€)" : "Ποσό είσπραξης (€)"} inputMode="decimal" required={!issuing}
        value={payment} placeholder={issuing ? "Προαιρετικά" : "0,00"} onChange={event => setPayment(event.target.value)}/>
    </label>
    {issuing && !!parseAmount(payment) && <p>Η είσπραξη θα καταχωριστεί με ημερομηνία {displayDate(date)}.</p>}
    {(!issuing || !!parseAmount(payment)) && <label>Τρόπος είσπραξης
      <select aria-label="Τρόπος είσπραξης" value={method} onChange={event => setMethod(event.target.value)}>
        {["Τραπεζική μεταφορά","Μετρητά","Κάρτα / POS","IRIS","Άλλο"].map(option => <option key={option}>{option}</option>)}
      </select>
    </label>}
    {error && <p role="alert">{error}</p>}
    <div className="form-actions"><button type="submit" className="btn-primary" disabled={issuing && !selected.size}>
      {busy ? "Αποθήκευση…" : "Καταχώριση"}</button>
      <button type="button" className="btn-secondary" onClick={close}>Ακύρωση</button>
    </div>
  </fieldset></form>;
}
