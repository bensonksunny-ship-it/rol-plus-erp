import {
  collection,
  doc,
  addDoc,
  getDocs,
  getDocFromServer,
  updateDoc,
  deleteDoc,
  increment,
  query,
  where,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import type { User, StudentUser, Role } from "@/types";
import type {
  FeeStructure,
  CreateFeeStructureInput,
  Transaction,
  CreateTransactionInput,
  EditableTransactionInput,
  PaymentMethod,
  TransactionStatus,
} from "@/types/finance";
import { logAction } from "@/services/audit/audit.service";
import { WAIVED, chargedAmountOf, creditedAmountOf, waivedAmountOf } from "@/lib/feeWaiver";

const TRANSACTIONS = "transactions";

const FEE_STRUCTURES = "fee_structures";

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function assertCenterExists(centerId: string): Promise<void> {
  const snap = await getDocFromServer(doc(db, "centers", centerId));
  if (!snap.exists()) throw new Error(`CENTER_NOT_FOUND: ${centerId}`);
}

async function fetchStudent(studentUid: string): Promise<StudentUser> {
  const snap = await getDocFromServer(doc(db, "users", studentUid));
  if (!snap.exists()) throw new Error(`USER_NOT_FOUND: ${studentUid}`);
  const user = snap.data() as User;
  if (user.role !== "student") throw new Error(`ROLE_MISMATCH: user ${studentUid} is not a student`);
  return user as StudentUser;
}

// ─── Fee Structure Functions ──────────────────────────────────────────────────

/**
 * Create a fee structure for a center.
 * Validates: center exists, no existing fee structure for the center.
 */
export async function createFeeStructure(
  data: CreateFeeStructureInput
): Promise<FeeStructure> {
  await assertCenterExists(data.centerId);

  // Enforce one fee structure per center
  const existing = await getDocs(
    query(collection(db, FEE_STRUCTURES), where("centerId", "==", data.centerId))
  );
  if (!existing.empty) {
    throw new Error(
      `FEE_STRUCTURE_EXISTS: center ${data.centerId} already has a fee structure`
    );
  }

  const ref = await addDoc(collection(db, FEE_STRUCTURES), {
    centerId:     data.centerId,
    amount:       data.amount,
    billingCycle: data.billingCycle,
    dueDay:       data.dueDay,
    lateFee:      data.lateFee,
    createdAt:    serverTimestamp(),
    updatedAt:    serverTimestamp(),
  });

  const snap = await getDocFromServer(ref);
  if (!snap.exists()) {
    throw new Error("FEE_STRUCTURE_CREATE_FAILED: document not found after write");
  }

  return { id: snap.id, ...snap.data() } as FeeStructure;
}

// ─── Transaction Functions ────────────────────────────────────────────────────

/**
 * Create a transaction and update student balance.
 * Validates: student exists + correct role, center exists.
 * Updates: transactions collection + users.currentBalance -= amount.
 */
export async function createTransaction(
  data: CreateTransactionInput
): Promise<Transaction> {
  if (data.amount <= 0) throw new Error("INVALID_AMOUNT: amount must be greater than 0");

  await fetchStudent(data.studentUid);
  await assertCenterExists(data.centerId);

  const ref = await addDoc(collection(db, TRANSACTIONS), {
    studentUid: data.studentUid,
    centerId:   data.centerId,
    amount:     data.amount,
    method:     data.method,
    receivedBy: data.receivedBy,
    date:       data.date,
    status:     data.status,
    createdAt:  serverTimestamp(),
  });

  const snap = await getDocFromServer(ref);
  if (!snap.exists()) throw new Error("TRANSACTION_CREATE_FAILED: document not found after write");

  // Deduct from student balance atomically
  await updateDoc(doc(db, "users", data.studentUid), {
    currentBalance: increment(-data.amount),
    updatedAt:      new Date().toISOString(),
  });

  logAction({
    action:        "TRANSACTION_CREATED",
    initiatorId:   data.receivedBy,
    initiatorRole: "admin",
    approverId:    null,
    approverRole:  null,
    reason:        null,
    metadata:      {
      transactionId: snap.id,
      studentUid:    data.studentUid,
      centerId:      data.centerId,
      amount:        data.amount,
      method:        data.method,
      status:        data.status,
    },
  });

  return { id: snap.id, ...snap.data() } as Transaction;
}

// No automatic charges: dues are only ever raised by hand (Finance → Mark Due).

/**
 * Get all transactions.
 */
export async function getTransactions(): Promise<Transaction[]> {
  const snap = await getDocs(collection(db, TRANSACTIONS));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }) as Transaction);
}

/**
 * Get the fee structure for a center.
 * Returns null if none exists.
 */
export async function getFeeStructureByCenter(
  centerId: string
): Promise<FeeStructure | null> {
  const snap = await getDocs(
    query(collection(db, FEE_STRUCTURES), where("centerId", "==", centerId))
  );

  if (snap.empty) return null;

  const d = snap.docs[0];
  return { id: d.id, ...d.data() } as FeeStructure;
}

// ─── Edit / Delete (admin) ────────────────────────────────────────────────────

/**
 * Returns the *signed* effect this transaction had on `users.currentBalance`
 * when it was originally written. To reverse, apply the negation.
 *
 * Convention used throughout the codebase:
 *   • Payment (UPI/Cash/Bank, type !== "deposit"):                    -amount  (reduces balance)
 *   • Deposit (type === "deposit"):                                   -amount  (reduces balance / adds credit)
 *   • Charge  (method === "auto"/"auto-monthly", type === "charge"/"fee_due"): +amount (increases balance / owed)
 *
 * Note: `billingMonth` deliberately plays NO part in this calculation. On a
 * fee_due it records the month being billed; on a payment it records the month
 * being settled (see computeDueSettlements). Either way the balance effect is
 * decided purely by type/method, so tagging a payment with a month never
 * changes what a student owes in total — only which due it is credited to.
 *
 * A "fee_due" transaction applies its charge the moment it's generated
 * (status "due"), independent of whether it's later marked "completed" by a
 * payment — so it counts as a charge regardless of status. The one exception is
 * a waiver ("Un-due"): the waived part stops counting (lib/feeWaiver.ts).
 */
export function transactionBalanceEffect(tx: Transaction): number {
  // A one-off admission fee is separate from tuition — never part of the balance.
  if (tx.type === "admission_fee") return 0;
  if (tx.type === "fee_due") return chargedAmountOf(tx);
  const isCharge =
    tx.method === "auto-monthly" ||
    tx.method === "auto" ||
    tx.type === "charge";
  if (isCharge) return tx.amount;
  // Payments/deposits only count once actually received. A discount given on
  // the payment comes off the balance too (cash + discount).
  if (tx.status !== "completed") return 0;
  return -creditedAmountOf(tx);
}

/**
 * Single source of truth for a student's outstanding balance:
 * Total Dues Generated − Total Payments Received, derived directly from the
 * transaction ledger rather than the denormalized `users.currentBalance`
 * cache (which can drift if a charge is ever applied without a matching
 * transaction record).
 *
 * Pass `asOfDate` (YYYY-MM-DD) to reconstruct the balance as of a past date;
 * omit it for the live balance.
 */
export function computeStudentBalances(
  transactions: Transaction[],
  asOfDate?: string,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const tx of transactions) {
    if (!tx.studentUid) continue;
    if (asOfDate && (tx.date ?? "").slice(0, 10) > asOfDate) continue;
    map.set(tx.studentUid, (map.get(tx.studentUid) ?? 0) + transactionBalanceEffect(tx));
  }
  return map;
}

// ─── Due settlement (which payments cleared which month) ──────────────────────

export type DueState = "unpaid" | "partial" | "paid";

export interface DueSettlement {
  dueId:        string;
  studentUid:   string;
  billingMonth: string;   // "YYYY-MM"
  dueAmount:    number;
  paidAmount:   number;   // total explicitly credited to this month
  remaining:    number;   // dueAmount − paidAmount, floored at 0
  state:        DueState;
  /** Written off via Un-due; already taken out of dueAmount. */
  waivedAmount: number;
}

/** True for a real money-in receipt (not a due, charge, or system auto-entry). */
export function isSettlingPayment(tx: Transaction): boolean {
  if (tx.status !== "completed") return false;
  if (tx.type === "admission_fee") return false;   // never settles a monthly due
  if (tx.type === "fee_due" || tx.type === "charge") return false;
  if (tx.method === "auto" || tx.method === "auto-monthly") return false;
  return true;
}

/**
 * The month a payment is explicitly credited to — `null` if it isn't tagged.
 *
 * Only new payments (recorded with the month picker) carry `billingMonth`.
 * Deliberately NOT falling back to "the payment's own date" here: a payment
 * dated this month is not reliably FOR this month — arrears paid late, an
 * unrelated deposit, anything logged with today's date regardless of which
 * bill it actually settles. Guessing by date previously caused a genuinely
 * unpaid month to read as settled whenever any same-month payment existed,
 * which made overdue students silently vanish from the list without any
 * data actually changing. See computeDueSettlements for how untagged
 * payments are handled instead (the due's own status field).
 */
export function paymentSettlesMonth(tx: Transaction): string | null {
  return tx.billingMonth ?? null;
}

/**
 * Reconciles every fee_due against the payments explicitly credited to its
 * month, keyed by `${studentUid}|${billingMonth}`.
 *
 * A due with at least one explicitly-tagged payment is reconciled by amount —
 * this is what lets a ₹500 payment against a ₹2,000 due leave ₹1,500 still
 * outstanding instead of closing the whole bill.
 *
 * A due with NO tagged payment (i.e. every historical due, until it receives
 * its first payment recorded through the new month picker) falls back to its
 * own `status` field — exactly what the app trusted before this reconciliation
 * existed, so historical records keep behaving as they always have.
 */
export function computeDueSettlements(transactions: Transaction[]): Map<string, DueSettlement> {
  const key = (uid: string, month: string) => `${uid}|${month}`;
  const settlements = new Map<string, DueSettlement>();
  const legacyStatus = new Map<string, TransactionStatus>();

  // 1) Seed one entry per fee_due.
  for (const tx of transactions) {
    if (!tx.studentUid || tx.type !== "fee_due") continue;
    const billingMonth = tx.billingMonth || (tx.date ?? "").slice(0, 7);
    if (!billingMonth) continue;
    const k = key(tx.studentUid, billingMonth);
    const existing = settlements.get(k);
    // Defensive: if a month was somehow billed twice, treat the total as owed
    // rather than dropping one silently.
    settlements.set(k, {
      dueId:        existing?.dueId ?? tx.id,
      studentUid:   tx.studentUid,
      billingMonth,
      // A waived due only still asks for the part that wasn't written off.
      dueAmount:    (existing?.dueAmount ?? 0) + chargedAmountOf(tx),
      paidAmount:   0,
      remaining:    0,
      state:        "unpaid",
      waivedAmount: (existing?.waivedAmount ?? 0) + waivedAmountOf(tx),
    });
    // A waived due carries no "completed" flag of its own; what's left of it
    // (if anything) is reconciled from tagged payments like any other.
    if (tx.status !== WAIVED || !legacyStatus.has(k)) legacyStatus.set(k, tx.status);
  }

  // 2) Credit only explicitly-tagged payments to their month.
  for (const tx of transactions) {
    if (!tx.studentUid || !isSettlingPayment(tx)) continue;
    const month = paymentSettlesMonth(tx);
    if (month === null) continue;   // untagged — resolved via legacy status below
    const k = key(tx.studentUid, month);
    const s = settlements.get(k);
    if (!s) continue;   // payment with no matching due — counts toward balance, not a settlement
    // Cash received + any discount given both settle the month.
    s.paidAmount += creditedAmountOf(tx);
  }

  // 2b) A payment saved without a month pays the due of the month it was paid
  //     IN (the month History files it under), up to what that month still
  //     needs. Any excess, or a payment in a month with no due, stays general
  //     credit, which the balance cap below spreads oldest-first. So a month's
  //     colour follows its own entries: paid 2 Sep → September Paid, even
  //     while July is unpaid.
  for (const tx of transactions) {
    if (!tx.studentUid || !isSettlingPayment(tx) || paymentSettlesMonth(tx) !== null) continue;
    const month = (tx.date ?? "").slice(0, 7);
    const s = month ? settlements.get(key(tx.studentUid, month)) : undefined;
    if (!s) continue;
    const need = Math.max(0, s.dueAmount - s.paidAmount);
    if (need > 0) s.paidAmount += Math.min(need, creditedAmountOf(tx));
  }

  // 3) Resolve state.
  settlements.forEach((s, k) => {
    if (s.paidAmount > 0) {
      // At least one tagged payment exists — reconcile by amount.
      s.remaining = Math.max(0, s.dueAmount - s.paidAmount);
      s.state = s.remaining > 0 ? "partial" : "paid";
      return;
    }
    // No tagged payment found for this due — trust the due's own status
    // field, exactly as the app did before amount-based reconciliation
    // existed. This is what keeps historical dues (paid the old way, before
    // payments recorded which month they settled) showing correctly instead
    // of being re-guessed from unrelated same-month transactions.
    const wasCompleted = legacyStatus.get(k) === "completed";
    s.remaining = wasCompleted ? 0 : Math.max(0, s.dueAmount);
    s.state     = wasCompleted ? "paid" : "unpaid";
  });

  // 4) A student can't owe more across their months than their ledger balance.
  //    Payments recorded without a month (older flow) are never guessed onto a
  //    month by date, but they do count in the balance — so cap the open months
  //    at what's really owed: the newest months keep the shortfall, older ones
  //    are treated as paid first (FIFO). A student whose ledger is at ₹0 or in
  //    credit therefore shows every month Paid, everywhere.
  //    Old automatic charges (auto / auto-monthly / charge) are left out here:
  //    they aren't monthly dues, so money paid must settle real dues first.
  const balance = new Map<string, number>();
  for (const tx of transactions) {
    if (!tx.studentUid) continue;
    if (tx.type === "charge" || tx.method === "auto" || tx.method === "auto-monthly") continue;
    balance.set(tx.studentUid, (balance.get(tx.studentUid) ?? 0) + transactionBalanceEffect(tx));
  }
  const openByStudent = new Map<string, DueSettlement[]>();
  settlements.forEach(s => {
    if (s.remaining > 0) (openByStudent.get(s.studentUid) ?? openByStudent.set(s.studentUid, []).get(s.studentUid)!).push(s);
  });
  openByStudent.forEach((open, uid) => {
    let owed = Math.max(0, balance.get(uid) ?? 0);
    const totalOpen = open.reduce((n, s) => n + s.remaining, 0);
    if (owed >= totalOpen) return;                       // nothing to cap
    open.sort((x, y) => y.billingMonth.localeCompare(x.billingMonth));   // newest first keep the debt
    for (const s of open) {
      const keep = Math.min(s.remaining, owed);
      owed -= keep;
      if (keep === s.remaining) continue;
      s.remaining  = keep;
      s.paidAmount = Math.max(s.paidAmount, s.dueAmount - keep);
      s.state      = keep <= 0 ? "paid" : "partial";
    }
  });

  return settlements;
}

// ─── Un-due (waive a fee due) ─────────────────────────────────────────────────

export interface WaiveFeeDueInput {
  dueId:      string;
  studentUid: string;
  /** What's still unpaid on that month, the part being written off. */
  amount:     number;
  reason:     string;
  by:         { uid: string; role: Role | string | null | undefined; name?: string | null };
  /** "scholarship" = the scholarship covers this due (Finance "Mark Covered"), not a mistake. */
  coveredBy?: "scholarship";
}

/**
 * "Un-due": the student isn't going to pay this month (break, discontinued,
 * continuation not confirmed). The due is kept, marked waived with the reason,
 * and only its unpaid part is written off. Payments already made stay.
 */
export async function waiveFeeDue(i: WaiveFeeDueInput): Promise<void> {
  const reason = i.reason.trim();
  if (!reason) throw new Error("A reason is required to un-due a fee.");
  if (!(i.amount > 0)) throw new Error("Nothing left to waive on this due.");

  const snap = await getDocFromServer(doc(db, TRANSACTIONS, i.dueId));
  if (!snap.exists()) throw new Error("That fee due no longer exists. Refresh and try again.");
  const due = { id: snap.id, ...snap.data() } as Transaction;
  if (due.type !== "fee_due") throw new Error("Only a fee due can be waived.");
  if (due.status === WAIVED) throw new Error("This due is already waived.");
  const amount = Math.min(i.amount, due.amount);

  await updateDoc(snap.ref, {
    status:            WAIVED,
    statusBeforeWaive: due.status,
    waivedAmount:      amount,
    waiveReason:       reason,
    waivedBy:          i.by.uid,
    waivedByName:      i.by.name ?? null,
    waivedAt:          new Date().toISOString(),
    ...(i.coveredBy ? { coveredBy: i.coveredBy } : {}),
  });
  await updateDoc(doc(db, "users", i.studentUid), {
    currentBalance: increment(-amount),
    updatedAt:      new Date().toISOString(),
  });
  logAction({
    action: i.coveredBy ? "FEE_DUE_COVERED" : "FEE_DUE_WAIVED", initiatorId: i.by.uid, initiatorRole: (i.by.role ?? "admin") as Role,
    approverId: null, approverRole: null, reason,
    metadata: { studentUid: i.studentUid, dueId: i.dueId, amount, billingMonth: due.billingMonth ?? null },
  });
}

/** Every month a student still owes something on, oldest first. */
export function outstandingDuesForStudent(
  settlements: Map<string, DueSettlement>,
  studentUid: string,
): DueSettlement[] {
  return Array.from(settlements.values())
    .filter(s => s.studentUid === studentUid && s.remaining > 0)
    .sort((a, b) => a.billingMonth.localeCompare(b.billingMonth));
}

// ─── Record a payment ─────────────────────────────────────────────────────────

export interface RecordPaymentInput {
  studentUid:   string;
  centerId:     string;
  amount:       number;          // net received, after any discount
  rawAmount?:   number;          // pre-discount amount, if a discount was applied
  discountAmt?: number;
  discountType?: string;
  method:       PaymentMethod;
  receivedBy:   string;
  date:         string;          // YYYY-MM-DD — the date money actually changed hands
  note?:        string | null;
  billingMonth: string | null;   // "YYYY-MM" this settles; null = unallocated credit
}

/**
 * Single entry point for recording money received. Replaces the two divergent
 * implementations that previously existed (the Finance page's inline panel and
 * the student profile's RecordPaymentModal), which disagreed on three things:
 *
 *   1. Which due got closed — one used the page's selected month, so paying a
 *      student whose unpaid due was from a different month silently marked
 *      nothing at all.
 *   2. `paidAt` — one stamped today regardless of the payment date the admin
 *      had just typed, so backdated payments recorded the wrong day.
 *   3. Discounts — supported in one flow only.
 *
 * A due is now closed only when it is actually settled in full; a short payment
 * leaves the remainder outstanding.
 */
export async function recordPayment(input: RecordPaymentInput): Promise<void> {
  if (input.amount <= 0) throw new Error("INVALID_AMOUNT: amount must be greater than 0");

  const payDate = input.date || new Date().toISOString().slice(0, 10);

  // 1) Write the receipt.
  await addDoc(collection(db, TRANSACTIONS), {
    studentUid:   input.studentUid,
    centerId:     input.centerId,
    amount:       input.amount,
    rawAmount:    input.rawAmount && input.rawAmount !== input.amount ? input.rawAmount : null,
    discountAmt:  input.discountAmt && input.discountAmt > 0 ? input.discountAmt : null,
    discountType: input.discountAmt && input.discountAmt > 0 ? (input.discountType ?? null) : null,
    method:       input.method,
    receivedBy:   input.receivedBy,
    note:         input.note?.trim() || null,
    date:         payDate,
    billingMonth: input.billingMonth,   // the month this settles
    status:       "completed",
    createdAt:    serverTimestamp(),
  });

  // 2) Reduce the denormalized balance cache — by the cash and the discount.
  const discount = input.discountAmt && input.discountAmt > 0 ? input.discountAmt : 0;
  await updateDoc(doc(db, "users", input.studentUid), {
    currentBalance: increment(-(input.amount + discount)),
    updatedAt:      new Date().toISOString(),
  });

  // 3) Close the targeted due only if it is now fully settled. Re-read the
  //    ledger rather than trusting a stale client snapshot, so concurrent
  //    payments can't both conclude the due is still short.
  if (!input.billingMonth) return;
  await syncDueStatus(input.studentUid, input.billingMonth, payDate);
}

/**
 * Re-stamp a month's fee_due from the payments that actually exist for it:
 * "completed" + paidAt when fully covered, otherwise "due" + paidAt null.
 * Called after a payment is recorded, edited or deleted — without it a
 * deleted payment left its due stamped Paid, and computeDueSettlements'
 * legacy fallback then reported the month as settled with no money behind it.
 */
export async function syncDueStatus(studentUid: string, billingMonth: string, paidOn?: string): Promise<void> {
  const snap = await getDocs(
    query(collection(db, TRANSACTIONS), where("studentUid", "==", studentUid)),
  );
  const txs = snap.docs.map(d => ({ id: d.id, ...d.data() }) as Transaction);
  const settlement = computeDueSettlements(txs).get(`${studentUid}|${billingMonth}`);
  if (!settlement) return;
  const due = txs.find(t => t.id === settlement.dueId);
  if (!due || due.status === WAIVED) return;   // waived dues keep their own status

  const covered = txs
    .filter(t => isSettlingPayment(t) && paymentSettlesMonth(t) === billingMonth)
    .reduce((n, t) => n + creditedAmountOf(t), 0);
  const dueRef = doc(db, TRANSACTIONS, settlement.dueId);
  if (covered > 0 && covered >= settlement.dueAmount) {
    const latest = txs
      .filter(t => isSettlingPayment(t) && paymentSettlesMonth(t) === billingMonth)
      .map(t => t.date ?? "").sort().pop();
    await updateDoc(dueRef, { status: "completed", paidAt: paidOn || latest || new Date().toISOString().slice(0, 10) });
  } else if (due.status === "completed" || (due as { paidAt?: unknown }).paidAt) {
    await updateDoc(dueRef, { status: "due", paidAt: null });
  }
}

/**
 * Edit an existing transaction. Reconciles `users.currentBalance` by the delta.
 * Only the fields in EditableTransactionInput may change.
 *
 * If the new amount differs from the old, balance moves by:
 *   delta = newEffect - oldEffect
 *   (e.g. payment 2000 → 2500 ⇒ oldEffect=-2000, newEffect=-2500, delta=-500 ⇒ balance -= 500)
 */
export async function editTransaction(
  txId: string,
  patch: EditableTransactionInput,
  editorUid: string,
  editorRole: Role,
): Promise<Transaction> {
  if (patch.amount <= 0) throw new Error("INVALID_AMOUNT: amount must be greater than 0");

  const txRef  = doc(db, TRANSACTIONS, txId);
  const txSnap = await getDocFromServer(txRef);
  if (!txSnap.exists()) throw new Error(`TRANSACTION_NOT_FOUND: ${txId}`);
  const oldTx = { id: txSnap.id, ...txSnap.data() } as Transaction;

  // Build the projected new transaction (locked fields preserved from old)
  const newTx: Transaction = {
    ...oldTx,
    amount:  patch.amount,
    method:  patch.method,
    date:    patch.date,
    status:  patch.status,
    note:    patch.note ?? null,
  };

  const oldEffect = transactionBalanceEffect(oldTx);
  const newEffect = transactionBalanceEffect(newTx);
  const delta     = newEffect - oldEffect;

  // 1) Persist the patch
  await updateDoc(txRef, {
    amount:    patch.amount,
    method:    patch.method,
    date:      patch.date,
    status:    patch.status,
    note:      patch.note ?? null,
    updatedAt: new Date().toISOString(),
    editedBy:  editorUid,
  });

  // 2) Reconcile student balance by the delta (only if non-zero)
  if (delta !== 0 && oldTx.studentUid) {
    await updateDoc(doc(db, "users", oldTx.studentUid), {
      currentBalance: increment(delta),
      updatedAt:      new Date().toISOString(),
    });
  }

  // 2b) A changed payment amount/status may open or close its month's due.
  const editedMonth = oldTx.type !== "fee_due" ? paymentSettlesMonth(oldTx) : null;
  if (oldTx.studentUid && editedMonth) await syncDueStatus(oldTx.studentUid, editedMonth);

  // 3) Audit
  logAction({
    action:        "TRANSACTION_EDITED",
    initiatorId:   editorUid,
    initiatorRole: editorRole,
    approverId:    null,
    approverRole:  null,
    reason:        null,
    metadata: {
      transactionId: txId,
      studentUid:    oldTx.studentUid,
      centerId:      oldTx.centerId,
      before: {
        amount: oldTx.amount,
        method: oldTx.method,
        date:   oldTx.date,
        status: oldTx.status,
        note:   oldTx.note ?? null,
      },
      after: {
        amount: newTx.amount,
        method: newTx.method,
        date:   newTx.date,
        status: newTx.status,
        note:   newTx.note ?? null,
      },
      balanceDelta: delta,
    },
  });

  return newTx;
}

/**
 * Hard-delete a transaction. Reverses its effect on `users.currentBalance`.
 * If the transaction was an auto-monthly fee-due charge, also clears the
 * student's `lastBilledMonth` if it matches — re-opening the cycle so a new
 * fee due can be generated for that month.
 */
export async function deleteTransaction(
  txId: string,
  deleterUid: string,
  deleterRole: Role,
): Promise<void> {
  const txRef  = doc(db, TRANSACTIONS, txId);
  const txSnap = await getDocFromServer(txRef);
  if (!txSnap.exists()) throw new Error(`TRANSACTION_NOT_FOUND: ${txId}`);
  const tx = { id: txSnap.id, ...txSnap.data() } as Transaction;

  const oldEffect = transactionBalanceEffect(tx);

  // 1) Reverse the balance effect (subtract the original effect)
  if (oldEffect !== 0 && tx.studentUid) {
    await updateDoc(doc(db, "users", tx.studentUid), {
      currentBalance: increment(-oldEffect),
      updatedAt:      new Date().toISOString(),
    });
  }

  // 2) If this was a fee-due generation, reopen the cycle for that student/month
  if (tx.method === "auto-monthly" && tx.billingMonth && tx.studentUid) {
    const studentRef  = doc(db, "users", tx.studentUid);
    const studentSnap = await getDocFromServer(studentRef);
    if (studentSnap.exists()) {
      const data = studentSnap.data() as { lastBilledMonth?: string };
      if (data.lastBilledMonth === tx.billingMonth) {
        await updateDoc(studentRef, {
          lastBilledMonth: null,
          updatedAt:       new Date().toISOString(),
        });
      }
    }
  }

  // 3) Hard delete
  await deleteDoc(txRef);

  // 3b) Removing a payment must reopen the due it had closed.
  const deletedMonth = tx.type !== "fee_due" ? paymentSettlesMonth(tx) : null;
  if (tx.studentUid && deletedMonth) await syncDueStatus(tx.studentUid, deletedMonth);

  // 4) Audit
  logAction({
    action:        "TRANSACTION_DELETED",
    initiatorId:   deleterUid,
    initiatorRole: deleterRole,
    approverId:    null,
    approverRole:  null,
    reason:        null,
    metadata: {
      transactionId: txId,
      studentUid:    tx.studentUid,
      centerId:      tx.centerId,
      amount:        tx.amount,
      method:        tx.method,
      date:          tx.date,
      status:        tx.status,
      billingMonth:  tx.billingMonth ?? null,
      reversedEffect: -oldEffect,
    },
  });
}

// ─── Admission fee (School of Music, before enrolment) ───────────────────────

export function isAdmissionFee(tx: Transaction): boolean {
  return tx.type === "admission_fee";
}

export interface RecordAdmissionFeeInput {
  admissionId:     string;
  payerName:       string;
  admissionNumber: string;
  centerId:        string;
  amount:          number;
  method:          "Cash" | "UPI" | "Card" | "Bank";
  reference:       string;
  date:            string;   // YYYY-MM-DD
  receivedBy:      string;
}

/**
 * Records a paid admission fee: a completed "admission_fee" transaction in the
 * Finance ledger (collections totals pick it up by centre straight away) and
 * the paid state on the application, which unlocks "Enroll Student".
 * Returns the transaction id.
 */
export async function recordAdmissionFee(i: RecordAdmissionFeeInput): Promise<string> {
  if (!(i.amount > 0)) throw new Error("Enter the admission fee amount.");
  if (!i.centerId) throw new Error("Select the centre.");
  const date = i.date || new Date().toISOString().slice(0, 10);
  const ref = await addDoc(collection(db, TRANSACTIONS), {
    studentUid:      "",               // set when the applicant is enrolled
    centerId:        i.centerId,
    amount:          i.amount,
    method:          i.method,
    receivedBy:      i.receivedBy,
    date,
    status:          "completed",
    type:            "admission_fee",
    note:            "Admission fee",
    reference:       i.reference.trim() || null,
    admissionId:     i.admissionId,
    payerName:       i.payerName,
    admissionNumber: i.admissionNumber,
    createdAt:       serverTimestamp(),
  });
  await updateDoc(doc(db, "admissions", i.admissionId), {
    admissionFeePaid:       true,
    admissionFeeAmount:     i.amount,
    admissionFeeMethod:     i.method,
    admissionFeeReference:  i.reference.trim() || null,
    admissionFeeDate:       date,
    admissionFeeCentreId:   i.centerId,
    admissionFeeTxId:       ref.id,
    admissionFeeRecordedBy: i.receivedBy,
    updatedAt:              new Date().toISOString(),
  });
  logAction({
    action: "ADMISSION_FEE_RECORDED", initiatorId: i.receivedBy, initiatorRole: "admin",
    approverId: null, approverRole: null, reason: null,
    metadata: { transactionId: ref.id, admissionId: i.admissionId, amount: i.amount, method: i.method, centerId: i.centerId },
  });
  return ref.id;
}

/** On enrolment: attach the admission-fee receipt to the new student + final centre. */
export async function linkAdmissionFeeToStudent(txId: string, studentUid: string, centerId: string, admissionNumber: string): Promise<void> {
  await updateDoc(doc(db, TRANSACTIONS, txId), { studentUid, centerId, admissionNumber });
}
