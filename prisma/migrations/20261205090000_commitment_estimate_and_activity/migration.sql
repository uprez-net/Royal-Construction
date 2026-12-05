-- What the offer's cost schedule expected a commitment to cost, and the
-- activity a trade commitment entered by hand is for. Both nullable: every
-- existing commitment reads its estimate from its activities' budgets, and a
-- booked trade package takes its activities from its bookings.
ALTER TABLE "ProjectCommitment" ADD COLUMN "estimatedAmount" DECIMAL(12,2);
ALTER TABLE "ProjectCommitment" ADD COLUMN "milestoneId" TEXT;

CREATE INDEX "ProjectCommitment_milestoneId_idx" ON "ProjectCommitment"("milestoneId");

ALTER TABLE "ProjectCommitment" ADD CONSTRAINT "ProjectCommitment_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE SET NULL ON UPDATE CASCADE;
