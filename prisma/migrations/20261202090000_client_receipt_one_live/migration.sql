-- One live client receipt per project, stage, amount, day and reference. A
-- double-clicked Record, or the same receipt saved from two tabs, is one
-- receipt; counting it twice overstates the money received. Two transfers of
-- the same amount on the same day differ by their reference. A voided receipt
-- is history and does not hold its place. NULLS NOT DISTINCT so two receipts
-- with no reference still collide. Partial, so Prisma cannot express it in
-- the schema (see the NOTE on ClientReceipt).
CREATE UNIQUE INDEX "ClientReceipt_one_live_receipt" ON "ClientReceipt"("projectId", "projectStage", "amount", "receivedDate", "reference") NULLS NOT DISTINCT WHERE "voidedAt" IS NULL;
