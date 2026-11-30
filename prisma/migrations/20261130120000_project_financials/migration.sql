-- CreateEnum
CREATE TYPE "CommitmentKind" AS ENUM ('TRADE', 'SUPPLIER', 'PROJECT_COST');

-- CreateEnum
CREATE TYPE "SupplyMode" AS ENUM ('LABOUR_ONLY', 'SUPPLY_AND_INSTALL', 'SUPPLY_ONLY', 'PROJECT_COST');

-- CreateEnum
CREATE TYPE "CommitmentSource" AS ENUM ('BOOKINGS', 'HBCF', 'MANUAL');

-- CreateEnum
CREATE TYPE "CommitmentChangeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "CommitmentChangeCategory" AS ENUM ('CHANGE', 'PERMIT', 'EXTRA');

-- CreateEnum
CREATE TYPE "PlannedPaymentStatus" AS ENUM ('PLANNED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CommitmentBillStatus" AS ENUM ('APPROVED', 'VOIDED');

-- CreateEnum
CREATE TYPE "AllowanceType" AS ENUM ('PC', 'PS');

-- CreateEnum
CREATE TYPE "TaxBasis" AS ENUM ('EX_GST', 'INC_GST');

-- CreateEnum
CREATE TYPE "FinancialPeriod" AS ENUM ('WEEKLY', 'MONTHLY');

-- AlterEnum
ALTER TYPE "TradieInvoiceInboxStatus" ADD VALUE 'HELD';

-- AlterTable
ALTER TABLE "Material" ADD COLUMN     "allowanceAmount" DECIMAL(12,2),
ADD COLUMN     "allowanceTaxBasis" "TaxBasis",
ADD COLUMN     "allowanceType" "AllowanceType",
ADD COLUMN     "commitmentId" TEXT,
ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "expectedDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "installedAt" TIMESTAMP(3),
ADD COLUMN     "milestoneId" TEXT,
ADD COLUMN     "orderedAt" TIMESTAMP(3),
ADD COLUMN     "ownershipConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "ownershipConfirmedBy" TEXT,
ADD COLUMN     "variationId" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "TradieInvoice" ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "paymentReference" TEXT;

-- AlterTable
ALTER TABLE "TradieInvoiceInbox" ADD COLUMN     "correctedAt" TIMESTAMP(3),
ADD COLUMN     "correctedById" TEXT,
ADD COLUMN     "extracted" JSONB,
ADD COLUMN     "lineItems" JSONB,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ProjectFinancialSettings" (
    "projectId" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL DEFAULT 'AUD',
    "timeZone" TEXT NOT NULL DEFAULT 'Australia/Sydney',
    "openingBalance" DECIMAL(12,2),
    "openingBalanceDate" TIMESTAMP(3),
    "openingBalanceSource" TEXT,
    "horizonWeeks" INTEGER NOT NULL DEFAULT 26,
    "period" "FinancialPeriod" NOT NULL DEFAULT 'WEEKLY',
    "updatedById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectFinancialSettings_pkey" PRIMARY KEY ("projectId")
);

-- CreateTable
CREATE TABLE "ProjectCommitment" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "kind" "CommitmentKind" NOT NULL,
    "source" "CommitmentSource" NOT NULL,
    "sourceKey" TEXT,
    "supplyMode" "SupplyMode",
    "tradieId" TEXT,
    "trade" TEXT,
    "supplierName" TEXT,
    "supplierEmail" TEXT,
    "description" TEXT NOT NULL,
    "baseAmount" DECIMAL(12,2),
    "baseTax" DECIMAL(12,2),
    "baseReason" TEXT,
    "sourceFileId" TEXT,
    "terms" TEXT,
    "earnedOverride" DECIMAL(12,2),
    "earnedOverrideReason" TEXT,
    "allocations" JSONB,
    "cancelledAt" TIMESTAMP(3),
    "createdById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectCommitment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommitmentChange" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "commitmentId" TEXT NOT NULL,
    "category" "CommitmentChangeCategory" NOT NULL DEFAULT 'CHANGE',
    "amount" DECIMAL(12,2) NOT NULL,
    "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "reason" TEXT NOT NULL,
    "status" "CommitmentChangeStatus" NOT NULL DEFAULT 'PENDING',
    "evidenceUrl" TEXT,
    "evidenceName" TEXT,
    "inboxId" TEXT,
    "variationId" TEXT,
    "effectiveDate" TIMESTAMP(3),
    "requestedById" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommitmentChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlannedPayment" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "commitmentId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "expectedDate" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "status" "PlannedPaymentStatus" NOT NULL DEFAULT 'PLANNED',
    "createdById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlannedPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommitmentBill" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "commitmentId" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "issuedDate" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3),
    "subTotal" DECIMAL(12,2) NOT NULL,
    "totalTax" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "amountPaid" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "paidAt" TIMESTAMP(3),
    "paymentReference" TEXT,
    "status" "CommitmentBillStatus" NOT NULL DEFAULT 'APPROVED',
    "documentUrl" TEXT,
    "documentName" TEXT,
    "notes" TEXT,
    "voidReason" TEXT,
    "enteredById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommitmentBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClientReceipt" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "projectStage" "ProjectStage",
    "amount" DECIMAL(12,2) NOT NULL,
    "receivedDate" TIMESTAMP(3) NOT NULL,
    "reference" TEXT,
    "recordedById" TEXT,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinancialAuditEvent" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "recordType" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actorId" TEXT,
    "channel" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinancialAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProjectCommitment_projectId_idx" ON "ProjectCommitment"("projectId");

-- CreateIndex
CREATE INDEX "ProjectCommitment_tradieId_idx" ON "ProjectCommitment"("tradieId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectCommitment_projectId_sourceKey_key" ON "ProjectCommitment"("projectId", "sourceKey");

-- CreateIndex
CREATE INDEX "CommitmentChange_commitmentId_idx" ON "CommitmentChange"("commitmentId");

-- CreateIndex
CREATE INDEX "CommitmentChange_projectId_idx" ON "CommitmentChange"("projectId");

-- CreateIndex
CREATE INDEX "PlannedPayment_commitmentId_idx" ON "PlannedPayment"("commitmentId");

-- CreateIndex
CREATE INDEX "PlannedPayment_projectId_idx" ON "PlannedPayment"("projectId");

-- CreateIndex
CREATE INDEX "CommitmentBill_commitmentId_idx" ON "CommitmentBill"("commitmentId");

-- CreateIndex
CREATE INDEX "CommitmentBill_projectId_idx" ON "CommitmentBill"("projectId");

-- CreateIndex
CREATE INDEX "ClientReceipt_projectId_idx" ON "ClientReceipt"("projectId");

-- CreateIndex
CREATE INDEX "FinancialAuditEvent_projectId_createdAt_idx" ON "FinancialAuditEvent"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "FinancialAuditEvent_recordType_recordId_idx" ON "FinancialAuditEvent"("recordType", "recordId");

-- CreateIndex
CREATE INDEX "Material_commitmentId_idx" ON "Material"("commitmentId");

-- AddForeignKey
ALTER TABLE "Material" ADD CONSTRAINT "Material_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Material" ADD CONSTRAINT "Material_commitmentId_fkey" FOREIGN KEY ("commitmentId") REFERENCES "ProjectCommitment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectFinancialSettings" ADD CONSTRAINT "ProjectFinancialSettings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectCommitment" ADD CONSTRAINT "ProjectCommitment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectCommitment" ADD CONSTRAINT "ProjectCommitment_tradieId_fkey" FOREIGN KEY ("tradieId") REFERENCES "Tradie"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitmentChange" ADD CONSTRAINT "CommitmentChange_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitmentChange" ADD CONSTRAINT "CommitmentChange_commitmentId_fkey" FOREIGN KEY ("commitmentId") REFERENCES "ProjectCommitment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlannedPayment" ADD CONSTRAINT "PlannedPayment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlannedPayment" ADD CONSTRAINT "PlannedPayment_commitmentId_fkey" FOREIGN KEY ("commitmentId") REFERENCES "ProjectCommitment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitmentBill" ADD CONSTRAINT "CommitmentBill_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitmentBill" ADD CONSTRAINT "CommitmentBill_commitmentId_fkey" FOREIGN KEY ("commitmentId") REFERENCES "ProjectCommitment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientReceipt" ADD CONSTRAINT "ClientReceipt_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT "FinancialAuditEvent_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

