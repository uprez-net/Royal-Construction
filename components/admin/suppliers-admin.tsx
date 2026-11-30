"use client";

import { Archive, ArchiveRestore, Pencil, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { TableCard } from "@/components/common/list-toolbar";
import { StatusPill } from "@/components/common/status-pill";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  TABLE_CELL_CLASS,
  TABLE_HEAD_CELL_CLASS,
  TABLE_HEAD_ROW_CLASS,
  TABLE_ROW_CLASS,
} from "@/components/ui/table-styles";
import {
  createSupplierAction,
  setSupplierArchivedAction,
  updateSupplierAction,
  type CompanyFinanceActionResult,
} from "@/lib/actions/company-finance";
import type { SupplierRecord } from "@/lib/domain/suppliers/directory";
import { cn } from "@/lib/utils";

// Admin → Suppliers: the merchants the office orders materials from. Its
// addresses are how an emailed bill is recognised as a supplier's, so each
// address belongs to one supplier.

type Draft = {
  name: string;
  abn: string;
  email: string;
  extraEmails: string;
  phone: string;
  terms: string;
  notes: string;
};

const EMPTY: Draft = {
  abn: "",
  email: "",
  extraEmails: "",
  name: "",
  notes: "",
  phone: "",
  terms: "",
};

function draftOf(supplier: SupplierRecord): Draft {
  return {
    abn: supplier.abn ?? "",
    email: supplier.email ?? "",
    extraEmails: supplier.extraEmails.join(", "),
    name: supplier.name,
    notes: supplier.notes ?? "",
    phone: supplier.phone ?? "",
    terms: supplier.terms ?? "",
  };
}

export function SuppliersAdmin({
  suppliers,
}: {
  suppliers: readonly SupplierRecord[];
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<SupplierRecord | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const visible = suppliers.filter((s) => showArchived || !s.archived);
  const archivedCount = suppliers.filter((s) => s.archived).length;

  const open = (target: SupplierRecord | "new") => {
    setEditing(target);
    setDraft(target === "new" ? EMPTY : draftOf(target));
    setError(null);
  };

  const submit = (
    write: () => Promise<CompanyFinanceActionResult>,
    success: string,
    onDone?: () => void,
  ) =>
    startTransition(async () => {
      const result = await write();
      if (!result.ok) {
        setError(result.error);
        toast.error(result.error);
        return;
      }
      toast.success(success);
      onDone?.();
      router.refresh();
    });

  const fields = {
    abn: draft.abn.trim() || null,
    email: draft.email.trim() || null,
    extraEmails: draft.extraEmails
      .split(/[,\s;]+/)
      .map((address) => address.trim())
      .filter(Boolean),
    name: draft.name.trim(),
    notes: draft.notes.trim() || null,
    phone: draft.phone.trim() || null,
    terms: draft.terms.trim() || null,
  };

  const field = (
    key: keyof Draft,
    label: string,
    options: { hint?: string; type?: string; required?: boolean } = {},
  ) => (
    <div className="space-y-1.5">
      <Label htmlFor={`supplier-${key}`}>
        {label}
        {options.required ? (
          <span className="text-destructive-ink"> *</span>
        ) : null}
      </Label>
      <Input
        id={`supplier-${key}`}
        type={options.type ?? "text"}
        value={draft[key]}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
      />
      {options.hint ? (
        <p className="text-xs text-muted-foreground">{options.hint}</p>
      ) : null}
    </div>
  );

  return (
    <TableCard
      header={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Switch
              id="show-archived-suppliers"
              checked={showArchived}
              onCheckedChange={setShowArchived}
            />
            <Label htmlFor="show-archived-suppliers" className="text-sm">
              Show archived ({archivedCount})
            </Label>
          </div>
          <Button type="button" onClick={() => open("new")}>
            <Plus className="size-4" aria-hidden="true" />
            Add supplier
          </Button>
        </div>
      }
    >
      {visible.length === 0 ? (
        <p className="px-5 py-8 text-sm text-muted-foreground">
          No suppliers yet. Add the merchants you order materials from; their
          orders are then raised from a project&apos;s Materials, and their
          emailed bills land in its Bills inbox.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse">
            <caption className="sr-only">Suppliers</caption>
            <thead className={TABLE_HEAD_ROW_CLASS}>
              <tr>
                {["Supplier", "Emails", "Terms", "Orders", "Status", ""].map(
                  (label, index) => (
                    <th
                      key={index}
                      scope="col"
                      className={TABLE_HEAD_CELL_CLASS}
                    >
                      {label || <span className="sr-only">Actions</span>}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {visible.map((supplier) => (
                <tr key={supplier.id} className={TABLE_ROW_CLASS}>
                  <th
                    scope="row"
                    className={cn(TABLE_CELL_CLASS, "text-left font-medium")}
                  >
                    {supplier.name}
                    {supplier.abn ? (
                      <span className="block text-xs font-normal text-muted-foreground">
                        ABN {supplier.abn}
                      </span>
                    ) : null}
                  </th>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono text-xs")}>
                    {supplier.email ?? (
                      <span className="font-sans text-warning-ink">
                        No email: orders cannot be emailed
                      </span>
                    )}
                    {supplier.extraEmails.map((address) => (
                      <span
                        key={address}
                        className="block text-muted-foreground"
                      >
                        {address}
                      </span>
                    ))}
                  </td>
                  <td className={TABLE_CELL_CLASS}>{supplier.terms ?? "—"}</td>
                  <td className={cn(TABLE_CELL_CLASS, "font-mono")}>
                    {supplier.orderCount}
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    <StatusPill
                      tone={supplier.archived ? "neutral" : "success"}
                    >
                      {supplier.archived ? "Archived" : "Active"}
                    </StatusPill>
                  </td>
                  <td className={TABLE_CELL_CLASS}>
                    <span className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => open(supplier)}
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                        Edit
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={isPending}
                        onClick={() =>
                          submit(
                            () =>
                              setSupplierArchivedAction({
                                archived: !supplier.archived,
                                supplierId: supplier.id,
                                version: supplier.version,
                              }),
                            supplier.archived
                              ? `${supplier.name} restored.`
                              : `${supplier.name} archived.`,
                          )
                        }
                      >
                        {supplier.archived ? (
                          <ArchiveRestore
                            className="size-3.5"
                            aria-hidden="true"
                          />
                        ) : (
                          <Archive className="size-3.5" aria-hidden="true" />
                        )}
                        {supplier.archived ? "Restore" : "Archive"}
                      </Button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(next) => !isPending && !next && setEditing(null)}
      >
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {editing === "new" ? "Add supplier" : `Edit ${draft.name}`}
            </DialogTitle>
            <DialogDescription>
              Bills emailed from any of its addresses go to the Bills inbox of
              the project its order number names. An address can belong to one
              supplier only.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            {field("name", "Name", { required: true })}
            {field("abn", "ABN")}
            {field("email", "Email for orders", {
              hint: "Where orders are sent.",
              type: "email",
            })}
            {field("extraEmails", "Other addresses its bills come from", {
              hint: "Separate with commas: accounts@, a rep.",
            })}
            {field("phone", "Phone")}
            {field("terms", "Payment terms", {
              hint: "Copied onto each order's commitment: 30 days EOM.",
            })}
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="supplier-notes">Notes</Label>
              <Textarea
                id="supplier-notes"
                value={draft.notes}
                onChange={(event) =>
                  setDraft({ ...draft, notes: event.target.value })
                }
              />
            </div>
          </div>
          {error ? (
            <p
              role="alert"
              className="text-sm font-medium text-destructive-ink"
            >
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isPending}
              onClick={() => setEditing(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={isPending || !fields.name}
              onClick={() =>
                submit(
                  () =>
                    editing === "new"
                      ? createSupplierAction(fields)
                      : updateSupplierAction({
                          ...fields,
                          supplierId: (editing as SupplierRecord).id,
                          version: (editing as SupplierRecord).version,
                        }),
                  editing === "new" ? "Supplier added." : "Supplier saved.",
                  () => setEditing(null),
                )
              }
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TableCard>
  );
}
