-- DropIndex
DROP INDEX "Order_paymentStatus_idx";

-- AlterTable
ALTER TABLE "Order" DROP COLUMN "amountPaid",
DROP COLUMN "paymentStatus";

-- DropEnum
DROP TYPE "PaymentStatus";

