-- DropIndex
DROP INDEX "Expense_userId_idx";

-- DropIndex
DROP INDEX "Income_userId_idx";

-- CreateIndex
CREATE INDEX "Expense_userId_date_idx" ON "Expense"("userId", "date");

-- CreateIndex
CREATE INDEX "Income_userId_date_idx" ON "Income"("userId", "date");
