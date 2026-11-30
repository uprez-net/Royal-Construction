"use client";

import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Flag,
  Loader2,
  MoreHorizontal,
  Plus,
  Send,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import {
  KPI_CELL_CLASS,
  KPI_LABEL_CLASS,
  KpiBand,
  kpiValueClass,
} from "@/components/common/kpi-band";
import { EmailPreviewFrame } from "@/components/common/email-preview-frame";
import { TableCard } from "@/components/common/list-toolbar";
import { CreateVariationModal } from "@/components/projects/create-variation-modal";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
} from "@/components/ui/table-styles";
import { useIdempotencyKeys } from "@/hooks/use-idempotency-key";
import {
  advanceMaterialAction,
  chooseAllowanceVariationAction,
  confirmMaterialOwnershipAction,
  correctMaterialAction,
  createMaterialAction,
  previewAllowanceEmailAction,
  sendAllowanceEmailAction,
  updateMaterialAction,
} from "@/lib/data/project-finance";
import type { FinanceMaterial } from "@/lib/domain/project-finance/overview";
import { cn } from "@/lib/utils";

import { SelectField } from "./commitment-dialogs";
import {
  SupplierOrderDialog,
  SupplierOrdersSection,
  type OrderDraftSeed,
} from "./supplier-orders";
import { SupplyModePill } from "./commitments-view";
import {
  MATERIAL_STATUS_LABELS,
  MATERIAL_STEPS,
  useFinance,
} from "./finance-context";
import {
  ActionDialog,
  MoneyField,
  ReasonDialog,
  TextField,
} from "./finance-dialogs";
import {
  centsInput,
  formatCents,
  formatDay,
  formatDollars,
  formatSignedCents,
  parseCents,
} from "./money";

type Status = (typeof MATERIAL_STEPS)[number];

function Ladder({ status }: { status: Status }) {
  const reached = MATERIAL_STEPS.indexOf(status);
  return (
    <ol
      className="flex gap-0.5"
      aria-label={`Status: ${MATERIAL_STATUS_LABELS[status]}`}
    >
      {MATERIAL_STEPS.map((step, index) => (
        <li
          key={step}
          aria-current={index === reached ? "step" : undefined}
          className={cn(
            "w-[3.6rem] rounded px-0.5 py-0.5 text-center text-[10px] font-semibold",
            index <= reached
              ? "bg-royal-gold-light text-royal-gold-ink-text"
              : "bg-muted text-muted-foreground",
          )}
        >
          {MATERIAL_STATUS_LABELS[step]}
        </li>
      ))}
    </ol>
  );
}

export function MaterialsView() {
  const { overview } = useFinance();
  const { materialSummary: summary } = overview;
  const [editing, setEditing] = useState<FinanceMaterial | "new" | null>(null);
  const [advancing, setAdvancing] = useState<FinanceMaterial | null>(null);
  const [correcting, setCorrecting] = useState<FinanceMaterial | null>(null);
  const [confirming, setConfirming] = useState<FinanceMaterial | null>(null);
  const [emailing, setEmailing] = useState<FinanceMaterial | null>(null);
  const [ordering, setOrdering] = useState<OrderDraftSeed | null>(null);
  const [variation, setVariation] = useState<{
    milestoneId: string | null;
    description: string;
    differenceCents: number;
  } | null>(null);
  const { run, projectId } = useFinance();
  const [flagError, setFlagError] = useState<string | null>(null);

  async function chooseVariation(material: FinanceMaterial) {
    setFlagError(null);
    const result = await chooseAllowanceVariationAction({
      materialId: material.id,
      projectId,
    });
    if (!result.ok) {
      setFlagError(result.error);
      return;
    }
    setVariation(result.prefill);
  }

  return (
    <div className="space-y-4">
      <KpiBand className="grid-cols-2 lg:grid-cols-4">
        {[
          [
            "Delivered",
            summary.deliveredCents,
            "Delivered or installed, bought direct",
          ],
          [
            "Ordered, not delivered",
            summary.orderedCents,
            "On order with a supplier",
          ],
          [
            "Selected, not ordered",
            summary.selectedCents,
            "Chosen, no order yet",
          ],
        ].map(([label, cents, foot]) => (
          <div key={label as string} className={KPI_CELL_CLASS}>
            <div className={KPI_LABEL_CLASS}>{label}</div>
            <div className={kpiValueClass(true)}>
              {formatDollars(cents as number)}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {foot} · ex GST
            </div>
          </div>
        ))}
        <div
          className={cn(
            KPI_CELL_CLASS,
            summary.netVarianceCents > 0 && "bg-warning-light",
          )}
        >
          <div className={KPI_LABEL_CLASS}>Net PC / PS difference</div>
          <div className={kpiValueClass(true)}>
            {formatSignedCents(summary.netVarianceCents)}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {summary.netVarianceCents > 0
              ? "Over the allowances: a client charge, subject to the contract"
              : summary.netVarianceCents < 0
                ? "Under the allowances: a client credit, subject to the contract"
                : "Within the allowances"}
          </div>
        </div>
      </KpiBand>
      <p className="text-xs text-muted-foreground">
        Each item&apos;s cost belongs to one commitment. Bought under a supplier
        order, its cash comes from that order&apos;s bills and plan; inside a
        trade package&apos;s price, it has no cash line of its own and is left
        out of the figures above. Delivery never moves a payment date.
      </p>

      {flagError ? (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>That follow-up could not start</AlertTitle>
          <AlertDescription>{flagError}</AlertDescription>
        </Alert>
      ) : null}

      <TableCard
        header={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-heading text-[17px] font-semibold">
              Materials
            </h2>
            <Button type="button" onClick={() => setEditing("new")}>
              <Plus className="size-4" aria-hidden="true" />
              Add material
            </Button>
          </div>
        }
      >
        {overview.materials.length === 0 ? (
          <p className="px-5 py-8 text-sm text-muted-foreground">
            No materials yet. Add the items the job needs, and link each to the
            supplier order or trade package that pays for it.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1180px] border-collapse">
              <caption className="sr-only">
                Materials, with status, dates, cost and allowance.
              </caption>
              <thead className={TABLE_HEAD_ROW_CLASS}>
                <tr>
                  {[
                    ["Item", ""],
                    ["Activity", ""],
                    ["Paid through", ""],
                    ["Status", ""],
                    ["Delivery", ""],
                    ["Bill due / paid", ""],
                    ["Actual", "text-right"],
                    ["Allowance", "text-right"],
                    ["vs allowance", "text-right"],
                    ["", ""],
                  ].map(([label, align], index) => (
                    <th
                      key={index}
                      scope="col"
                      className={cn(TABLE_HEAD_CELL_CLASS, "px-3", align)}
                    >
                      {label || <span className="sr-only">Actions</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {overview.materials.map((m) => {
                  const variance = m.allowance?.varianceCents ?? null;
                  const next =
                    MATERIAL_STEPS[MATERIAL_STEPS.indexOf(m.status) + 1];
                  return (
                    <tr key={m.id} className={TABLE_ROW_CLASS}>
                      <th
                        scope="row"
                        className={cn(
                          TABLE_CELL_CLASS,
                          "min-w-48 px-3 text-left font-semibold",
                        )}
                      >
                        {m.name}
                        <span className="block text-xs font-normal text-muted-foreground">
                          {m.quantity} × {m.category}
                          {m.insideTradePrice
                            ? " · inside the trade price, no separate cash"
                            : ""}
                        </span>
                        {m.duplicateRisk ? (
                          <span className="mt-0.5 flex items-center gap-1 text-xs font-medium text-destructive-ink">
                            <AlertTriangle
                              className="size-3.5"
                              aria-hidden="true"
                            />
                            May also be in the trade price
                          </span>
                        ) : null}
                        {m.duplicateRisk
                        || (m.allowance?.varianceCents ?? 0) !== 0
                        || (m.status === "PENDING" && !m.commitmentKey) ? (
                          <span className="mt-0.5 block text-xs font-normal text-warning-ink">
                            Next: {m.nextAction}
                          </span>
                        ) : null}
                      </th>
                      <td className={cn(TABLE_CELL_CLASS, "px-3")}>
                        {m.milestoneName ?? "—"}
                      </td>
                      <td className={cn(TABLE_CELL_CLASS, "px-3")}>
                        {m.commitmentLabel ?? (
                          <span className="text-muted-foreground">
                            Not linked
                          </span>
                        )}
                        <span className="mt-0.5 block">
                          <SupplyModePill mode={m.supplyMode} />
                        </span>
                      </td>
                      <td className={cn(TABLE_CELL_CLASS, "px-3")}>
                        <Ladder status={m.status} />
                      </td>
                      <td className={cn(TABLE_CELL_CLASS, "px-3 font-mono")}>
                        {m.insideTradePrice
                          ? "—"
                          : formatDay(m.expectedDeliveryDay)}
                      </td>
                      <td
                        className={cn(
                          TABLE_CELL_CLASS,
                          "px-3 font-mono text-xs",
                        )}
                      >
                        {m.insideTradePrice ? (
                          "via trade"
                        ) : (
                          <>
                            {m.invoiceDueDay ? (
                              <>due {formatDay(m.invoiceDueDay)}</>
                            ) : (
                              "no bill"
                            )}
                            {m.paidDay ? (
                              <span className="block">
                                paid {formatDay(m.paidDay)}
                              </span>
                            ) : null}
                            {m.terms ? (
                              <span className="block font-sans text-muted-foreground">
                                {m.terms}
                              </span>
                            ) : null}
                          </>
                        )}
                      </td>
                      <td
                        className={cn(
                          TABLE_CELL_CLASS,
                          "px-3 text-right font-mono",
                        )}
                      >
                        {formatCents(m.totalCents)}
                      </td>
                      <td
                        className={cn(
                          TABLE_CELL_CLASS,
                          "px-3 text-right font-mono",
                        )}
                      >
                        {m.allowance ? (
                          <>
                            {m.allowance.type} {formatCents(m.allowance.cents)}
                            <span className="block font-sans text-[11px] text-muted-foreground">
                              {m.allowance.taxBasis === "INC_GST"
                                ? "inc GST"
                                : "ex GST"}
                            </span>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td
                        className={cn(
                          TABLE_CELL_CLASS,
                          "px-3 text-right font-mono",
                          variance !== null
                            && variance > 0
                            && "text-destructive-ink",
                          variance !== null
                            && variance < 0
                            && "text-success-ink",
                        )}
                      >
                        {m.allowance === null ? (
                          "—"
                        ) : variance === null ? (
                          <span className="font-sans text-xs text-muted-foreground">
                            tax not known
                          </span>
                        ) : variance === 0 ? (
                          "Matches"
                        ) : (
                          <>
                            {formatSignedCents(variance)}
                            <span className="block font-sans text-[11px]">
                              {variance > 0 ? "client charge" : "client credit"}
                            </span>
                          </>
                        )}
                      </td>
                      <td className={cn(TABLE_CELL_CLASS, "px-3")}>
                        <span className="flex items-center justify-end gap-1">
                          {next ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setAdvancing(m)}
                            >
                              Mark {MATERIAL_STATUS_LABELS[next].toLowerCase()}
                            </Button>
                          ) : null}
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={`More for ${m.name}`}
                              >
                                <MoreHorizontal
                                  className="size-4"
                                  aria-hidden="true"
                                />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onSelect={() => setEditing(m)}>
                                Edit
                              </DropdownMenuItem>
                              {m.status !== "PENDING" ? (
                                <DropdownMenuItem
                                  onSelect={() => setCorrecting(m)}
                                >
                                  Correct status
                                </DropdownMenuItem>
                              ) : null}
                              {m.duplicateRisk ? (
                                <DropdownMenuItem
                                  onSelect={() => setConfirming(m)}
                                >
                                  Confirm it is not in the trade price
                                </DropdownMenuItem>
                              ) : null}
                              {!m.commitmentKey
                              && overview.suppliers.length > 0 ? (
                                <DropdownMenuItem
                                  onSelect={() =>
                                    setOrdering({ materialIds: [m.id] })
                                  }
                                >
                                  Order from a supplier…
                                </DropdownMenuItem>
                              ) : null}
                            </DropdownMenuContent>
                          </DropdownMenu>
                          {variance ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="icon"
                                  aria-label={`Follow up the allowance difference on ${m.name}`}
                                >
                                  <Flag
                                    className="size-4 text-warning-ink"
                                    aria-hidden="true"
                                  />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onSelect={() => void chooseVariation(m)}
                                >
                                  Raise a variation…
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={m.commitmentKind !== "TRADE"}
                                  onSelect={() => setEmailing(m)}
                                >
                                  Ask the tradie to confirm the amount…
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </TableCard>

      <SupplierOrdersSection onNew={setOrdering} />
      <SupplierOrderDialog
        order={null}
        seed={ordering}
        open={ordering !== null}
        onClose={() => setOrdering(null)}
      />

      <MaterialDialog material={editing} onClose={() => setEditing(null)} />
      <AdvanceDialog material={advancing} onClose={() => setAdvancing(null)} />
      <CorrectStatusDialog
        material={correcting}
        onClose={() => setCorrecting(null)}
      />
      <AllowanceEmailDialog
        material={emailing}
        onClose={() => setEmailing(null)}
      />
      <ReasonDialog
        open={confirming !== null}
        onOpenChange={(o) => !o && setConfirming(null)}
        title="Confirm it is not in the trade price"
        description={`${confirming?.name ?? ""} is bought on a supplier order, and its activity's trade package is supply and install. Confirm the tradie's price does not include it, so it is not paid twice.`}
        label="How you checked"
        submitLabel="Confirm"
        onSubmit={(note) =>
          run(
            () =>
              confirmMaterialOwnershipAction({
                materialId: confirming!.id,
                note,
                projectId,
                version: confirming!.version,
              }),
            "Confirmed.",
          )
        }
      />
      {variation ? (
        <CreateVariationModal
          projectId={projectId}
          open
          onOpenChange={(open) => !open && setVariation(null)}
          initialMilestoneId={variation.milestoneId}
          initialReason={variation.description}
          initialPriceChangeCents={variation.differenceCents}
        />
      ) : null}
    </div>
  );
}

function MaterialDialog({
  material,
  onClose,
}: {
  material: FinanceMaterial | "new" | null;
  onClose: () => void;
}) {
  const { overview, run, projectId } = useFinance();
  const existing = material && material !== "new" ? material : null;
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [total, setTotal] = useState("");
  const [milestoneId, setMilestoneId] = useState("");
  const [commitmentKey, setCommitmentKey] = useState("");
  const [delivery, setDelivery] = useState("");
  const [allowanceType, setAllowanceType] = useState<"" | "PC" | "PS">("");
  const [allowance, setAllowance] = useState("");
  const [taxBasis, setTaxBasis] = useState<"EX_GST" | "INC_GST">("EX_GST");
  const key =
    material === null ? null : material === "new" ? "new" : material.id;
  const [shown, setShown] = useState<string | null>(null);
  if (key !== shown) {
    setShown(key);
    setName(existing?.name ?? "");
    setCategory(existing?.category ?? "");
    setQuantity(String(existing?.quantity ?? 1));
    setTotal(centsInput(existing?.totalCents));
    setMilestoneId(existing?.milestoneId ?? "");
    setCommitmentKey(existing?.commitmentKey ?? "");
    setDelivery(existing?.expectedDeliveryDay ?? "");
    setAllowanceType(existing?.allowance?.type ?? "");
    setAllowance(centsInput(existing?.allowance?.cents));
    setTaxBasis(existing?.allowance?.taxBasis ?? "EX_GST");
  }
  const totalCents = parseCents(total);
  const allowanceCents = parseCents(allowance);
  const owners = overview.commitments.filter((c) => c.kind !== "PROJECT_COST");
  const fields = {
    allowance:
      allowanceType && allowanceCents !== null
        ? { cents: allowanceCents, taxBasis, type: allowanceType }
        : null,
    category,
    commitmentKey: commitmentKey || null,
    expectedDeliveryDay: delivery || null,
    milestoneId: milestoneId || null,
    name,
    quantity: Number(quantity),
    totalCents: totalCents ?? 0,
  };
  return (
    <ActionDialog
      open={material !== null}
      onOpenChange={(open) => !open && onClose()}
      title={existing ? `Edit ${existing.name}` : "Add a material"}
      description="Link it to the supplier order that pays for it, or to the trade package whose price includes it. Without a supplier order yet, add one under Commitments first."
      submitLabel={existing ? "Save" : "Add material"}
      wide
      disabled={
        !name.trim()
        || totalCents === null
        || !(Number(quantity) >= 1)
        || (allowanceType !== "" && allowanceCents === null)
      }
      onSubmit={() =>
        run(
          () =>
            existing
              ? updateMaterialAction({
                  ...fields,
                  materialId: existing.id,
                  projectId,
                  version: existing.version,
                })
              : createMaterialAction({ ...fields, projectId }),
          existing ? "Material saved." : "Material added.",
        )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Item" value={name} onChange={setName} required />
        <TextField
          label="Category"
          value={category}
          onChange={setCategory}
          hint="e.g. Bathware, Tiles."
        />
        <TextField
          label="Quantity"
          type="number"
          inputMode="numeric"
          value={quantity}
          onChange={setQuantity}
          required
        />
        <MoneyField
          label="Actual cost ex GST"
          value={total}
          onChange={setTotal}
          required
        />
        <SelectField
          label="Activity"
          value={milestoneId}
          onChange={setMilestoneId}
          placeholder="Not tagged"
          options={overview.milestones.map((m) => ({
            label: m.name,
            value: m.id,
          }))}
        />
        <SelectField
          label="Paid through"
          value={commitmentKey}
          onChange={setCommitmentKey}
          placeholder="Not linked yet"
          options={owners.map((c) => ({
            label: `${c.label}${c.kind === "TRADE" ? " (inside trade price)" : ""}`,
            value: c.key,
          }))}
        />
        <TextField
          label="Expected delivery"
          type="date"
          value={delivery}
          onChange={setDelivery}
        />
        <div />
        <SelectField
          label="Contract allowance"
          value={allowanceType}
          onChange={setAllowanceType}
          placeholder="None"
          options={[
            { label: "Prime cost (PC)", value: "PC" },
            { label: "Provisional sum (PS)", value: "PS" },
          ]}
        />
        {allowanceType ? (
          <div className="grid grid-cols-2 gap-3">
            <MoneyField
              label="Allowance"
              value={allowance}
              onChange={setAllowance}
              required
            />
            <SelectField
              label="Stated"
              value={taxBasis}
              onChange={setTaxBasis}
              options={[
                { label: "Ex GST", value: "EX_GST" },
                { label: "Inc GST", value: "INC_GST" },
              ]}
            />
          </div>
        ) : null}
      </div>
    </ActionDialog>
  );
}

function AdvanceDialog({
  material,
  onClose,
}: {
  material: FinanceMaterial | null;
  onClose: () => void;
}) {
  const { overview, run, projectId } = useFinance();
  const [day, setDay] = useState(overview.asOf);
  const [shown, setShown] = useState<string | null>(null);
  if ((material?.id ?? null) !== shown) {
    setShown(material?.id ?? null);
    setDay(overview.asOf);
  }
  const next = material
    ? MATERIAL_STEPS[MATERIAL_STEPS.indexOf(material.status) + 1]
    : undefined;
  return (
    <ActionDialog
      open={material !== null && next !== undefined}
      onOpenChange={(open) => !open && onClose()}
      title={`Mark ${material?.name ?? ""} ${next ? MATERIAL_STATUS_LABELS[next].toLowerCase() : ""}`}
      description={
        next === "DELIVERED"
          ? "Delivered goods count as earned on their order. The payment date does not move: that is the bill's."
          : "Recorded with you and the day it happened."
      }
      submitLabel={`Mark ${next ? MATERIAL_STATUS_LABELS[next].toLowerCase() : ""}`}
      onSubmit={() =>
        run(
          () =>
            advanceMaterialAction({
              day,
              materialId: material!.id,
              projectId,
              to: next!,
              version: material!.version,
            }),
          `Marked ${next ? MATERIAL_STATUS_LABELS[next].toLowerCase() : ""}.`,
        )
      }
    >
      <TextField
        label="On"
        type="date"
        value={day}
        onChange={setDay}
        required
      />
    </ActionDialog>
  );
}

function CorrectStatusDialog({
  material,
  onClose,
}: {
  material: FinanceMaterial | null;
  onClose: () => void;
}) {
  const { run, projectId } = useFinance();
  const [to, setTo] = useState<Status | "">("");
  const [reason, setReason] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  if ((material?.id ?? null) !== shown) {
    setShown(material?.id ?? null);
    setTo("");
    setReason("");
  }
  const earlier = material
    ? MATERIAL_STEPS.slice(0, MATERIAL_STEPS.indexOf(material.status))
    : [];
  return (
    <ActionDialog
      open={material !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Correct the status of ${material?.name ?? ""}`}
      description="Moves it back, clears the dates it undoes, and records why."
      submitLabel="Correct status"
      disabled={!to || !reason.trim()}
      onSubmit={() =>
        run(
          () =>
            correctMaterialAction({
              materialId: material!.id,
              projectId,
              reason,
              to: to as Status,
              version: material!.version,
            }),
          "Status corrected.",
        )
      }
    >
      <SelectField
        label="Back to"
        value={to}
        onChange={setTo}
        required
        options={earlier.map((s) => ({
          label: MATERIAL_STATUS_LABELS[s],
          value: s,
        }))}
      />
      <TextField label="Reason" value={reason} onChange={setReason} required />
    </ActionDialog>
  );
}

/**
 * Ask the tradie to confirm an amount that differs from its allowance. The
 * email is shown exactly as it will go and sent only when the office presses
 * Send; whether it went, or why not, is recorded either way.
 */
function AllowanceEmailDialog({
  material,
  onClose,
}: {
  material: FinanceMaterial | null;
  onClose: () => void;
}) {
  const { projectId } = useFinance();
  const keys = useIdempotencyKeys();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  if ((material?.id ?? null) !== shown) {
    setShown(material?.id ?? null);
    setError(null);
  }
  const preview = useQuery({
    enabled: material !== null,
    gcTime: 0,
    queryFn: async () => {
      const result = await previewAllowanceEmailAction({
        materialId: material!.id,
        projectId,
      });
      if (!result.ok) throw new Error(result.error);
      return result.email;
    },
    queryKey: ["allowance-email", projectId, material?.id],
    staleTime: 0,
  });

  async function send() {
    if (!material || busy || !preview.data) return;
    setBusy(true);
    setError(null);
    try {
      // Sent only as previewed: the server refuses it if the item changed
      // since, and the same key keeps a retry from sending twice.
      const result = await sendAllowanceEmailAction({
        attemptKey: keys.current(material.id),
        materialId: material.id,
        materialVersion: preview.data.materialVersion,
        projectId,
      });
      if (!result.ok) {
        setError(result.error);
        if (result.code === "domain_stale_version") void preview.refetch();
        return;
      }
      keys.rotate(material.id);
      toast.success(
        result.alreadySent
          ? `This email already went to ${result.to}; nothing was sent again.`
          : `Sent to ${result.to}.`,
      );
      onClose();
    } catch {
      // The key is kept: the email may have gone with no answer back, and a
      // retry on the same key cannot send it twice.
      setError("The email could not be confirmed as sent. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={material !== null}
      onOpenChange={(open) => !busy && !open && onClose()}
    >
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Ask the tradie to confirm the amount</DialogTitle>
          <DialogDescription>
            A question, not a claim: nothing is varied, and the email goes only
            when you press Send.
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
              title="Email preview"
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
            disabled={busy || !preview.data}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="size-4" aria-hidden="true" />
            )}
            Send to tradie
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
