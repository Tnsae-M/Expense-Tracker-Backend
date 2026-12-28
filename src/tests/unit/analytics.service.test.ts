import { test, expect, vi, describe, beforeEach } from "vitest";
import { prisma } from "../../config/lib";
import { cache } from "../../config/cache";
import { getMonthlyAnalytics } from "../../services/analytics.service";
import { createExpense } from "../../services/expense.service";
import { addIncome } from "../../services/income.service";
import { updateUserProfile } from "../../services/user.service";
import { updateCategory } from "../../services/category.service";

vi.mock("../../config/lib", () => ({
  prisma: {
    category: { findMany: vi.fn(), update: vi.fn() },
    income: { aggregate: vi.fn(), create: vi.fn() },
    expense: { aggregate: vi.fn(), groupBy: vi.fn(), create: vi.fn() },
    user: { findUnique: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
}));

describe("Analytics Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cache.clearL1();
  });

  describe("getMonthlyAnalytics", () => {
    test("should return calculated monthly analytics using Promise.all without $transaction", async () => {
      vi.mocked(prisma.category.findMany).mockResolvedValue([
        { id: 1, name: "Food" },
      ] as never);

      vi.mocked(prisma.income.aggregate).mockResolvedValue({ _sum: { amount: 5000 } } as never);
      vi.mocked(prisma.expense.aggregate).mockResolvedValue({ _sum: { amount: 2000 } } as never);
      vi.mocked(prisma.expense.groupBy)
        .mockResolvedValueOnce([{ categoryId: 1, _sum: { amount: 2000 } }] as never)
        .mockResolvedValueOnce([{ categoryId: 1, _sum: { amount: 2000 } }] as never);
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ monthlyBudget: 4000 } as never);

      const filter = { month: 11, year: 2023, category: "Food" };
      const result = await getMonthlyAnalytics(filter, "user-123");

      expect(result.totalIncome).toBe(5000);
      expect(result.totalExpense).toBe(2000);
      expect(result.remaining_balance).toBe(3000);
      expect(result.budget_comparision.difference).toBe(2000); // budget(4000) - expense(2000)
      expect(result.budget_comparision.spending_percentage).toBe(50);
      expect(result.top_spending_category?.name).toBe("Food");
      expect(result.top_spending_category?.totalSpent).toBe(2000);
      expect(result.categorySpending[0].category).toBe("Food");
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test("should reuse categoryGroups for top spending when category filter is omitted", async () => {
      vi.mocked(prisma.category.findMany).mockResolvedValue([
        { id: 1, name: "Food" },
        { id: 2, name: "Transport" },
      ] as never);

      vi.mocked(prisma.income.aggregate).mockResolvedValue({ _sum: { amount: 5000 } } as never);
      vi.mocked(prisma.expense.aggregate).mockResolvedValue({ _sum: { amount: 2500 } } as never);
      vi.mocked(prisma.expense.groupBy).mockResolvedValue([
        { categoryId: 1, _sum: { amount: 2000 } },
        { categoryId: 2, _sum: { amount: 500 } },
      ] as never);
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ monthlyBudget: 4000 } as never);

      const result = await getMonthlyAnalytics(
        { month: 11, year: 2023 },
        "user-123",
      );

      expect(result.top_spending_category?.name).toBe("Food");
      expect(result.top_spending_category?.totalSpent).toBe(2000);
      expect(result.categorySpending).toHaveLength(2);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test("should cache monthly analytics across normalized queries and invalidate on expense, income, budget, and category mutations", async () => {
      vi.mocked(prisma.category.findMany).mockResolvedValue([
        { id: 1, name: "Food" },
      ] as never);
      vi.mocked(prisma.income.aggregate).mockResolvedValue({ _sum: { amount: 5000 } } as never);
      vi.mocked(prisma.expense.aggregate).mockResolvedValue({ _sum: { amount: 1000 } } as never);
      vi.mocked(prisma.expense.groupBy).mockResolvedValue([
        { categoryId: 1, _sum: { amount: 1000 } },
      ] as never);
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ monthlyBudget: 4000 } as never);

      // 1. First read populates cache; second read with whitespace/casing variation hits cache
      await getMonthlyAnalytics({ month: 11, year: 2023, category: "Food" }, "user-123");
      await getMonthlyAnalytics({ month: 11, year: 2023, category: " food " }, "user-123");
      expect(prisma.expense.aggregate).toHaveBeenCalledTimes(1);

      // 2. Expense mutation invalidates analytics
      vi.mocked(prisma.expense.create).mockResolvedValue({ id: 10 } as never);
      await createExpense(
        {
          title: "Dinner",
          description: "Meal",
          amount: 200,
          paymentMethod: "Cash",
          date: new Date("2023-11-05"),
          categoryId: 1,
        },
        "user-123",
      );
      await getMonthlyAnalytics({ month: 11, year: 2023, category: "Food" }, "user-123");
      expect(prisma.expense.aggregate).toHaveBeenCalledTimes(2);

      // 3. Income mutation invalidates analytics
      vi.mocked(prisma.income.create).mockResolvedValue({ id: 20 } as never);
      await addIncome({ source: "Job", description: "Pay", amount: 500 }, "user-123");
      await getMonthlyAnalytics({ month: 11, year: 2023, category: "Food" }, "user-123");
      expect(prisma.expense.aggregate).toHaveBeenCalledTimes(3);

      // 4. Budget mutation invalidates analytics
      vi.mocked(prisma.user.update).mockResolvedValue({
        id: "user-123",
        monthlyBudget: 6000,
        password: "x",
      } as never);
      await updateUserProfile({ monthlyBudget: 6000 }, "user-123");
      await getMonthlyAnalytics({ month: 11, year: 2023, category: "Food" }, "user-123");
      expect(prisma.expense.aggregate).toHaveBeenCalledTimes(4);

      // 5. Category mutation invalidates analytics
      vi.mocked(prisma.category.update).mockResolvedValue({ id: 1, name: "Dining" } as never);
      await updateCategory(1, "Dining");
      await getMonthlyAnalytics({ month: 11, year: 2023, category: "Dining" }, "user-123");
      expect(prisma.expense.aggregate).toHaveBeenCalledTimes(5);
    });
  });
});
