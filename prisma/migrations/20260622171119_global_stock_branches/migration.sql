-- CreateEnum
CREATE TYPE "BranchType" AS ENUM ('PHYSICAL', 'ONLINE');

-- AlterEnum
BEGIN;
CREATE TYPE "LedgerReason_new" AS ENUM ('PURCHASE', 'PRODUCTION_CONSUME', 'PRODUCTION_OUTPUT', 'SALE', 'RESERVATION_HOLD', 'RESERVATION_RELEASE', 'RETURN_IN', 'ADJUSTMENT');
ALTER TABLE "StockLedger" ALTER COLUMN "reason" TYPE "LedgerReason_new" USING ("reason"::text::"LedgerReason_new");
ALTER TYPE "LedgerReason" RENAME TO "LedgerReason_old";
ALTER TYPE "LedgerReason_new" RENAME TO "LedgerReason";
DROP TYPE "public"."LedgerReason_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_locationId_fkey";

-- DropForeignKey
ALTER TABLE "ProductionOrder" DROP CONSTRAINT "ProductionOrder_locationId_fkey";

-- DropForeignKey
ALTER TABLE "Purchase" DROP CONSTRAINT "Purchase_locationId_fkey";

-- DropForeignKey
ALTER TABLE "StockBalance" DROP CONSTRAINT "StockBalance_locationId_fkey";

-- DropForeignKey
ALTER TABLE "StockLedger" DROP CONSTRAINT "StockLedger_locationId_fkey";

-- DropIndex
DROP INDEX "StockBalance_itemType_itemId_idx";

-- DropIndex
DROP INDEX "StockBalance_itemType_itemId_locationId_key";

-- DropIndex
DROP INDEX "StockLedger_itemType_itemId_locationId_idx";

-- AlterTable
ALTER TABLE "Order" DROP COLUMN "locationId",
ADD COLUMN     "branchId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "ProductionOrder" DROP COLUMN "locationId";

-- AlterTable
ALTER TABLE "Purchase" DROP COLUMN "locationId";

-- AlterTable
ALTER TABLE "Reservation" DROP COLUMN "locationId";

-- AlterTable
ALTER TABLE "StockBalance" DROP COLUMN "locationId";

-- AlterTable
ALTER TABLE "StockLedger" DROP COLUMN "locationId";

-- DropTable
DROP TABLE "Location";

-- DropEnum
DROP TYPE "LocationType";

-- CreateTable
CREATE TABLE "Branch" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" "BranchType" NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Branch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Branch_code_key" ON "Branch"("code");

-- CreateIndex
CREATE INDEX "Order_branchId_idx" ON "Order"("branchId");

-- CreateIndex
CREATE UNIQUE INDEX "StockBalance_itemType_itemId_key" ON "StockBalance"("itemType", "itemId");

-- CreateIndex
CREATE INDEX "StockLedger_itemType_itemId_idx" ON "StockLedger"("itemType", "itemId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

