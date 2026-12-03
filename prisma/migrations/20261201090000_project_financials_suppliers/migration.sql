-- Project financials, second part: the supplier directory and supplier
-- orders, supplier bills in the shared bills inbox, the part of a bill the
-- office withholds, and the company overhead pool and BAS settings.
-- Additive: every new column is nullable or has a default.

-- CreateEnum
CREATE TYPE "SupplierOrderStatus" AS ENUM ('DRAFT', 'SENT', 'PLACED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BasCycle" AS ENUM ('QUARTERLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "BasAccountingBasis" AS ENUM ('CASH', 'ACCRUAL');

-- CreateEnum
CREATE TYPE "BasDueRule" AS ENUM ('ATO_STANDARD', 'TAX_AGENT');

-- AlterEnum
ALTER TYPE "OutboxEventKind" ADD VALUE 'SUPPLIER_ORDER_SEND';

-- AlterEnum
ALTER TYPE "CommitmentSource" ADD VALUE 'SUPPLIER_ORDER';

-- AlterTable
ALTER TABLE "TradieInvoice" ADD COLUMN     "withheldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "withheldAt" TIMESTAMP(3),
ADD COLUMN     "withheldById" TEXT,
ADD COLUMN     "withheldReason" TEXT,
ADD COLUMN     "withheldTax" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "TradieInvoiceInbox" ADD COLUMN     "commitmentBillId" TEXT,
ADD COLUMN     "supplierId" TEXT,
ADD COLUMN     "supplierOrderId" TEXT,
ALTER COLUMN "tradieId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ProjectCommitment" ADD COLUMN     "supplierId" TEXT;

-- AlterTable: a company-wide change has no project.
ALTER TABLE "FinancialAuditEvent" ALTER COLUMN "projectId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "CommitmentBill" ADD COLUMN     "withheldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "withheldAt" TIMESTAMP(3),
ADD COLUMN     "withheldById" TEXT,
ADD COLUMN     "withheldReason" TEXT,
ADD COLUMN     "withheldTax" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Supplier" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "abn" TEXT,
    "email" TEXT,
    "extraEmails" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "phone" TEXT,
    "terms" TEXT,
    "notes" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierOrder" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "status" "SupplierOrderStatus" NOT NULL DEFAULT 'DRAFT',
    "description" TEXT NOT NULL,
    "lines" JSONB NOT NULL,
    "subTotal" DECIMAL(12,2) NOT NULL,
    "totalTax" DECIMAL(12,2),
    "deliveryDate" TIMESTAMP(3),
    "deliveryAddress" TEXT,
    "expectedPaymentDate" TIMESTAMP(3),
    "notes" TEXT,
    "supplierReference" TEXT,
    "commitmentId" TEXT,
    "sentTo" TEXT,
    "sentAt" TIMESTAMP(3),
    "placedAt" TIMESTAMP(3),
    "placedById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyFinanceSettings" (
    "id" TEXT NOT NULL DEFAULT 'company',
    "basEnabled" BOOLEAN NOT NULL DEFAULT false,
    "basCycle" "BasCycle" NOT NULL DEFAULT 'QUARTERLY',
    "basBasis" "BasAccountingBasis" NOT NULL DEFAULT 'CASH',
    "basDueRule" "BasDueRule" NOT NULL DEFAULT 'ATO_STANDARD',
    "updatedById" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyFinanceSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyOverheadRate" (
    "id" TEXT NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "monthlyAmount" DECIMAL(12,2) NOT NULL,
    "source" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyOverheadRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Supplier_name_idx" ON "Supplier"("name");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierOrder_reference_key" ON "SupplierOrder"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierOrder_commitmentId_key" ON "SupplierOrder"("commitmentId");

-- CreateIndex
CREATE INDEX "SupplierOrder_projectId_idx" ON "SupplierOrder"("projectId");

-- CreateIndex
CREATE INDEX "SupplierOrder_supplierId_idx" ON "SupplierOrder"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyOverheadRate_effectiveFrom_key" ON "CompanyOverheadRate"("effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "TradieInvoiceInbox_commitmentBillId_key" ON "TradieInvoiceInbox"("commitmentBillId");

-- CreateIndex
CREATE INDEX "TradieInvoiceInbox_supplierId_idx" ON "TradieInvoiceInbox"("supplierId");

-- CreateIndex
CREATE INDEX "ProjectCommitment_supplierId_idx" ON "ProjectCommitment"("supplierId");

-- AddForeignKey
ALTER TABLE "TradieInvoiceInbox" ADD CONSTRAINT "TradieInvoiceInbox_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradieInvoiceInbox" ADD CONSTRAINT "TradieInvoiceInbox_supplierOrderId_fkey" FOREIGN KEY ("supplierOrderId") REFERENCES "SupplierOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradieInvoiceInbox" ADD CONSTRAINT "TradieInvoiceInbox_commitmentBillId_fkey" FOREIGN KEY ("commitmentBillId") REFERENCES "CommitmentBill"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectCommitment" ADD CONSTRAINT "ProjectCommitment_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierOrder" ADD CONSTRAINT "SupplierOrder_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierOrder" ADD CONSTRAINT "SupplierOrder_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierOrder" ADD CONSTRAINT "SupplierOrder_commitmentId_fkey" FOREIGN KEY ("commitmentId") REFERENCES "ProjectCommitment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- An inbox entry is from exactly one sender: a tradie or a supplier.
ALTER TABLE "TradieInvoiceInbox" ADD CONSTRAINT "TradieInvoiceInbox_one_sender_check" CHECK (("tradieId" IS NULL) <> ("supplierId" IS NULL));

-- A withheld part is never negative.
ALTER TABLE "TradieInvoice" ADD CONSTRAINT "TradieInvoice_withheld_check" CHECK ("withheldAmount" >= 0 AND "withheldTax" >= 0);
ALTER TABLE "CommitmentBill" ADD CONSTRAINT "CommitmentBill_withheld_check" CHECK ("withheldAmount" >= 0 AND "withheldTax" >= 0);
