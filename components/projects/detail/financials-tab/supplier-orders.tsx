"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, Minus, Plus, Send } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { EmailPreviewFrame } from "@/components/common/email-preview-frame";
import { TableCard } from "@/components/common/list-toolbar";
import { StatusPill } from "@/components/common/status-pill";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
} from "@/components/ui/table-styles";
import { useIdempotencyKeys } from "@/hooks/use-idempotency-key";
import {
  cancelSupplierOrderAction,
  placeSupplierOrderAction,
  previewSupplierOrderEmailAction,
  saveSupplierOrderAction,
  sendSupplierOrderAction,
} from "@/lib/data/project-finance";
import type { FinanceSupplierOrder } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";

import { SelectField } from "./commitment-dialogs";
import {
  financeKey,
  SUPPLIER_ORDER_STATUS_LABELS,
  SUPPLIER_ORDER_STATUS_TONES,
  useFinance,
} from "./finance-context";
import {
  ActionDialog,
  MoneyField,
  ReasonDialog,
  TextField,
} from "./finance-dialogs";
import { centsInput, formatCents, formatDay, parseCents } from "./money";

// Supplier orders, on the Materials view: draft an order with a supplier from
// the directory, read the email it will send, then send it -- or mark it
// placed when it went by phone or a portal. Sending or placing is what makes
// it the commitment that owns its cost and marks its materials ordered
// (lib/domain/project-finance/supplier-orders.ts).

/** What a new order starts with: nothing, or the materials picked for it. */
export type OrderDraftSeed = {
  readonly materialIds: readonly string[];
};

export function SupplierOrdersSection({
  onNew,
}: {
  onNew: (seed: OrderDraftSeed) => void;
}) {
  const { overview, run, projectId, openView } = useFinance();
  const [editing, setEditing] = useState<FinanceSupplierOrder | null>(null);
  const [sending, setSending] = useState<FinanceSupplierOrder | null>(null);
  const [placing, setPlacing] = useState<FinanceSupplierOrder | null>(null);
  const [cancelling, setCancelling] = useState<FinanceSupplierOrder | null>(
    null,
  );
  const orders = overview.supplierOrders;

  return (
    <TableCard
      header={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-heading text-[17px] font-semibold">
              Supplier orders
            </h2>
            <p className="text-xs text-muted-foreground">
              A draft commits nothing. Sent or placed, it becomes the supplier
              commitment its materials and bills belong to.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => onNew({ materialIds: [] })}
            disabled={overview.suppliers.length === 0}
          >
            <Plus className="size-4" aria-hidden="true" />
            New supplier order
          </Button>
        </div>
      }
    >
      {overview.suppliers.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted-foreground">
          No suppliers are listed yet. Add the merchants you order from under{" "}
          <Link
            href="/admin/suppliers"
            className="font-medium text-royal-gold-ink-text underline-offset-2 hover:underline"
          >
            Admin, Suppliers
          </Link>
          , then raise orders here.
        </p>
      ) : orders.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted-foreground">
          No supplier orders on this project yet.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] border-collapse">
            <caption className="sr-only">
              Supplier orders on this project.
            </caption>
            <thead className={TABLE_HEAD_ROW_CLASS}>
              <tr>
                {[
                  "Order",
                  "Supplier",
                  "For",
                  "Delivery",
                  "Ex GST",
                  "Status",
                  "",
                ].map((label, index) => (
                  <th
                    key={index}
                    scope="col"
                    className={cn(
                      TABLE_HEAD_CELL_CLASS,
                      label === "Ex GST" && "text-right",
                    )}
                  >
                    {label || <span className="sr-only">Actions</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.id} className={TABLE_ROW_CLASS}>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono text-xs")}>
                    {order.reference}
                  </td>
                  <td className={TABLE_CELL_CLASS}>{order.supplierName}</td>
                  <td className={TABLE_CELL_CLASS}>
                    {order.description}
                    <span className="block text-xs text-muted-foreground">
                      {order.lines.length} line
                      {order.lines.length === 1 ? "" : "s"}
                      {order.cancelReason
                        ? ` · cancelled: ${order.cancelReason}`
                        : ""}
                    </span>
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono text-xs")}>
                    {formatDay(order.deliveryDay)}
                  </td>
                  <td className={cn(TABLE_CELL_CLASS, "text-right font-mono")}>
                    {formatCents(order.subTotalCents)}
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    <StatusPill
                      tone={SUPPLIER_ORDER_STATUS_TONES[order.status]}
                    >
                      {SUPPLIER_ORDER_STATUS_LABELS[order.status]}
                    </StatusPill>
                    {order.sentTo ? (
                      <span className="block text-[11px] text-muted-foreground">
                        to {order.sentTo}
                      </span>
                    ) : null}
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    <span className="flex flex-wrap justify-end gap-1">
                      {order.status === "DRAFT" ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => setSending(order)}
                          >
                            <Send className="size-3.5" aria-hidden="true" />
                            Review and send
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setPlacing(order)}
                          >
                            Mark placed
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditing(order)}
                          >
                            Edit
                          </Button>
                        </>
                      ) : null}
                      {order.commitmentKey && order.status !== "CANCELLED" ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            openView("commitments", {
                              commitment: order.commitmentKey,
                            })
                          }
                        >
                          Open commitment
                        </Button>
                      ) : null}
                      {order.status !== "CANCELLED" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setCancelling(order)}
                        >
                          Cancel
                        </Button>
                      ) : null}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <SupplierOrderDialog
        order={editing}
        seed={null}
        open={editing !== null}
        onClose={() => setEditing(null)}
      />
      <SendSupplierOrderDialog
        order={sending}
        onClose={() => setSending(null)}
      />
      <ActionDialog
        open={placing !== null}
        onOpenChange={(o) => !o && setPlacing(null)}
        title={`Mark ${placing?.reference ?? "this order"} placed`}
        description="For an order placed by phone, at the counter or on the supplier's own site. Nothing is emailed. It becomes the commitment for its materials, and they are marked ordered."
        submitLabel="Mark placed"
        onSubmit={() =>
          run(
            () =>
              placeSupplierOrderAction({
                orderId: placing!.id,
                projectId,
                version: placing!.version,
              }),
            "Order placed.",
          )
        }
      >
        <p className="text-sm">
          {placing?.supplierName} ·{" "}
          {placing ? formatCents(placing.subTotalCents) : ""} ex GST
        </p>
      </ActionDialog>
      <ReasonDialog
        open={cancelling !== null}
        onOpenChange={(o) => !o && setCancelling(null)}
        title={`Cancel ${cancelling?.reference ?? "this order"}`}
        description={
          cancelling?.status === "DRAFT"
            ? "The draft is kept, marked cancelled."
            : "Its commitment is withdrawn and its materials not yet delivered go back to selected. Refused once a bill is recorded against it. Nothing is sent to the supplier: tell them yourself."
        }
        submitLabel="Cancel order"
        destructive
        onSubmit={(reason) =>
          run(
            () =>
              cancelSupplierOrderAction({
                orderId: cancelling!.id,
                projectId,
                reason,
                version: cancelling!.version,
              }),
            "Order cancelled.",
          )
        }
      />
    </TableCard>
  );
}

type LineDraft = {
  materialId: string | null;
  description: string;
  quantity: string;
  unit: string;
};

function linesFrom(
  order: FinanceSupplierOrder | null,
  seed: OrderDraftSeed | null,
  materials: ReturnType<typeof useFinance>["overview"]["materials"],
): LineDraft[] {
  if (order) {
    return order.lines.map((line) => ({
      description: line.description,
      materialId: line.materialId,
      quantity: String(line.quantity),
      unit: centsInput(line.unitCents),
    }));
  }
  const seeded = (seed?.materialIds ?? []).flatMap((id) => {
    const material = materials.find((m) => m.id === id);
    if (!material) return [];
    return [
      {
        description: material.name,
        materialId: material.id,
        quantity: String(material.quantity),
        unit: centsInput(
          material.quantity > 0
            ? Math.round(material.totalCents / material.quantity)
            : material.totalCents,
        ),
      },
    ];
  });
  return seeded.length
    ? seeded
    : [{ description: "", materialId: null, quantity: "1", unit: "" }];
}

/** Create a draft order, or edit one that has not gone yet. */
export function SupplierOrderDialog({
  order,
  seed,
  open,
  onClose,
}: {
  order: FinanceSupplierOrder | null;
  seed: OrderDraftSeed | null;
  open: boolean;
  onClose: () => void;
}) {
  const { overview, run, projectId } = useFinance();
  const [supplierId, setSupplierId] = useState("");
  const [description, setDescription] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([]);
  const [tax, setTax] = useState("");
  const [deliveryDay, setDeliveryDay] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [paymentDay, setPaymentDay] = useState("");
  const [supplierReference, setSupplierReference] = useState("");
  const [notes, setNotes] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const showing = open
    ? (order?.id ?? `new:${seed?.materialIds.join(",")}`)
    : null;
  if (showing !== shown) {
    setShown(showing);
    if (open) {
      setSupplierId(order?.supplierId ?? "");
      setDescription(order?.description ?? "");
      setLines(linesFrom(order, seed, overview.materials));
      setTax(centsInput(order?.taxCents ?? null));
      setDeliveryDay(order?.deliveryDay ?? "");
      setDeliveryAddress(order?.deliveryAddress ?? overview.siteAddress ?? "");
      setPaymentDay(order?.expectedPaymentDay ?? "");
      setSupplierReference(order?.supplierReference ?? "");
      setNotes(order?.notes ?? "");
    }
  }

  // A material already paid through another commitment cannot be ordered
  // again; the one on this draft stays available to it.
  const available = overview.materials.filter(
    (m) => !m.commitmentKey || lines.some((line) => line.materialId === m.id),
  );
  const parsed = lines.map((line) => ({
    description: line.description.trim(),
    materialId: line.materialId,
    quantity: Number(line.quantity),
    unitCents: parseCents(line.unit),
  }));
  const subTotal = parsed.reduce(
    (t, line) =>
      t
      + (Number.isFinite(line.quantity) && line.unitCents !== null
        ? Math.round(line.quantity * line.unitCents)
        : 0),
    0,
  );
  const taxCents = tax.trim() ? parseCents(tax) : null;
  const ready =
    supplierId !== ""
    && description.trim() !== ""
    && parsed.length > 0
    && parsed.every(
      (line) =>
        line.description
        && Number.isFinite(line.quantity)
        && line.quantity > 0
        && line.unitCents !== null,
    )
    && (!tax.trim() || taxCents !== null);
  const update = (index: number, change: Partial<LineDraft>) =>
    setLines((all) =>
      all.map((line, i) => (i === index ? { ...line, ...change } : line)),
    );

  return (
    <ActionDialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={order ? `Edit ${order.reference}` : "New supplier order"}
      description="A draft commits nothing. Prices ex GST, as the supplier quoted them. Once it is sent or placed its lines are fixed."
      submitLabel={order ? "Save draft" : "Save as draft"}
      wide
      disabled={!ready}
      onSubmit={() =>
        run(
          () =>
            saveSupplierOrderAction({
              deliveryAddress: deliveryAddress.trim() || null,
              deliveryDay: deliveryDay || null,
              description: description.trim(),
              expectedPaymentDay: paymentDay || null,
              lines: parsed.map((line) => ({
                description: line.description,
                materialId: line.materialId,
                quantity: line.quantity,
                unitCents: line.unitCents!,
              })),
              notes: notes.trim() || null,
              orderId: order?.id ?? null,
              projectId,
              supplierId,
              supplierReference: supplierReference.trim() || null,
              taxCents,
              version: order?.version ?? null,
            }),
          order ? "Draft saved." : "Draft order saved.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField
          label="Supplier"
          value={supplierId}
          required
          onChange={setSupplierId}
          options={overview.suppliers.map((supplier) => ({
            label: supplier.email
              ? supplier.name
              : `${supplier.name} (no email)`,
            value: supplier.id,
          }))}
        />
        <TextField
          label="What it is for"
          value={description}
          onChange={setDescription}
          required
          placeholder="Bathroom tiles and adhesive"
        />
      </div>

      <fieldset className="space-y-2">
        <legend className="text-[13px] font-semibold">Lines</legend>
        <ul className="space-y-2">
          {lines.map((line, index) => (
            <li
              key={index}
              className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[11rem_1fr_5.5rem_8rem_auto]"
            >
              <SelectField
                label="Material"
                value={line.materialId ?? "none"}
                onChange={(next) => {
                  const material = overview.materials.find(
                    (m) => m.id === next,
                  );
                  update(index, {
                    description: material ? material.name : line.description,
                    materialId: material ? material.id : null,
                    quantity: material
                      ? String(material.quantity)
                      : line.quantity,
                  });
                }}
                options={[
                  { label: "Not a listed material", value: "none" },
                  ...available.map((m) => ({ label: m.name, value: m.id })),
                ]}
              />
              <TextField
                label={`Line ${index + 1}`}
                value={line.description}
                onChange={(value) => update(index, { description: value })}
                required
              />
              <TextField
                label="Qty"
                value={line.quantity}
                inputMode="decimal"
                onChange={(value) => update(index, { quantity: value })}
                required
              />
              <MoneyField
                label="Unit ex GST"
                value={line.unit}
                onChange={(value) => update(index, { unit: value })}
                required
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove line ${index + 1}`}
                disabled={lines.length === 1}
                onClick={() =>
                  setLines((all) => all.filter((_, i) => i !== index))
                }
              >
                <Minus className="size-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              setLines((all) => [
                ...all,
                { description: "", materialId: null, quantity: "1", unit: "" },
              ])
            }
          >
            <Plus className="size-4" aria-hidden="true" />
            Add a line
          </Button>
          <p className="text-sm">
            Total ex GST{" "}
            <span className="font-mono font-medium">
              {formatCents(subTotal)}
            </span>
          </p>
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField
          label="GST on the order"
          value={tax}
          onChange={setTax}
          hint="As the supplier's quote or price list states it. Leave empty if it does not say: no rate is assumed."
        />
        <TextField
          label="Supplier's quote number"
          value={supplierReference}
          onChange={setSupplierReference}
        />
        <TextField
          label="Delivery date"
          type="date"
          value={deliveryDay}
          onChange={setDeliveryDay}
        />
        <TextField
          label="Deliver to"
          value={deliveryAddress}
          onChange={setDeliveryAddress}
        />
        <TextField
          label="Expected payment date"
          type="date"
          value={paymentDay}
          onChange={setPaymentDay}
          hint="Puts the whole amount on the cash forecast. Empty: it shows as not dated until a bill or a plan dates it."
        />
        <TextField
          label="Notes for the supplier"
          value={notes}
          onChange={setNotes}
        />
      </div>
    </ActionDialog>
  );
}

/** Read the order email exactly as it will go, then send it. */
function SendSupplierOrderDialog({
  order,
  onClose,
}: {
  order: FinanceSupplierOrder | null;
  onClose: () => void;
}) {
  const { projectId } = useFinance();
  const queryClient = useQueryClient();
  const keys = useIdempotencyKeys();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  if ((order?.id ?? null) !== shown) {
    setShown(order?.id ?? null);
    setError(null);
  }
  const preview = useQuery({
    enabled: order !== null,
    gcTime: 0,
    queryFn: async () => {
      const result = await previewSupplierOrderEmailAction({
        orderId: order!.id,
        projectId,
      });
      if (!result.ok) throw new Error(result.error);
      return result.email;
    },
    queryKey: ["supplier-order-email", projectId, order?.id, order?.version],
    staleTime: 0,
  });

  async function send() {
    if (!order || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await sendSupplierOrderAction({
        attemptKey: keys.current(order.id),
        orderId: order.id,
        projectId,
        version: order.version,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      keys.rotate(order.id);
      queryClient.setQueryData(financeKey(projectId), result.overview);
      toast.success(
        result.alreadySent
          ? `This order already went to ${result.to}; nothing was sent again. It is now placed.`
          : `Order sent to ${result.to} and placed.`,
      );
      onClose();
    } catch {
      // The key is kept: the email may have gone with no answer back, and a
      // retry on the same key cannot send it twice.
      void queryClient.invalidateQueries({ queryKey: financeKey(projectId) });
      setError(
        "The order could not be confirmed as sent. The figures have been reloaded; try again and it will not be sent twice.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={order !== null}
      onOpenChange={(o) => !busy && !o && onClose()}
    >
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            Send {order?.reference} to {order?.supplierName}
          </DialogTitle>
          <DialogDescription>
            The email goes only when you press Send. Sending places the order:
            it becomes the commitment for its materials, and they are marked
            ordered.
          </DialogDescription>
        </DialogHeader>
        {preview.isPending ? (
          <p
            role="status"
            className="flex items-center gap-2 py-8 text-sm text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            Preparing the email…
          </p>
        ) : preview.isError ? (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>Nothing to send</AlertTitle>
            <AlertDescription>{preview.error.message}</AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-3">
            <dl className="grid gap-1 text-sm sm:grid-cols-[6rem_1fr]">
              <dt className="text-muted-foreground">To</dt>
              <dd className="font-mono">{preview.data.to}</dd>
              <dt className="text-muted-foreground">Subject</dt>
              <dd className="font-medium">{preview.data.subject}</dd>
            </dl>
            <EmailPreviewFrame
              html={preview.data.html}
              title="Order email preview"
              editable={false}
              maxHeight={420}
            />
          </div>
        )}
        {error ? (
          <p role="alert" className="text-sm font-medium text-destructive-ink">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => void send()}
            disabled={busy || !preview.isSuccess}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="size-4" aria-hidden="true" />
            )}
            Send order
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
