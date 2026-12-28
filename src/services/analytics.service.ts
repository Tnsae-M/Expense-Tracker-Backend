import { AnalyticsQuerySchema } from "../schemas/analytics.schema";
import { prisma } from "../config/lib";
import { cache } from "../config/cache";
import { CACHE_KEYS, CACHE_TTL } from "../config/cache-keys";
import { getAllCategories } from "./category.service";
import { fetchProfile } from "./user.service";

export const getMonthlyAnalytics = async function (
  filter: AnalyticsQuerySchema,
  userId: string,
) {
  const month = Number(filter.month);
  const year = Number(filter.year);
  const category = filter.category?.trim();

  const [anaVer, catVer] = await Promise.all([
    cache.getVersion(CACHE_KEYS.anaVer(userId)),
    cache.getVersion(CACHE_KEYS.CATEGORIES_VER),
  ]);
  const cacheKey = CACHE_KEYS.analytics(
    userId,
    anaVer,
    catVer,
    year,
    month,
    category,
  );

  return cache.getOrLoad(
    cacheKey,
    async () => {
      const startDate = new Date(year, month - 1, 1, 0, 0, 0, 0);
      const endDate = new Date(year, month, 0, 23, 59, 59, 999);
      const categories = await getAllCategories();
      let targetId: number | undefined;
      if (category) {
        const matchCate = categories.find(
          (c) => c.name.toLocaleLowerCase() === category.toLocaleLowerCase(),
        );
        targetId = matchCate ? matchCate.id : -1;
      }
      const whereClause = {
        userId: userId,
        date: {
          gte: startDate,
          lte: endDate,
        },
      };
      const [totalIncome, totalExpense, categoryGroups, userBudget] =
        await Promise.all([
          prisma.income.aggregate({
            _sum: { amount: true },
            where: whereClause,
          }),
          prisma.expense.aggregate({
            _sum: { amount: true },
            where: whereClause,
          }),
          prisma.expense.groupBy({
            by: ["categoryId"],
            _sum: { amount: true },
            orderBy: { _sum: { amount: "desc" } },
            where: { ...whereClause, categoryId: targetId },
          }),
          fetchProfile(userId),
        ]);

      // Reuse categoryGroups when no category filter is set to avoid a duplicate groupBy query
      const topSpendingCategory = category
        ? await prisma.expense.groupBy({
            by: ["categoryId"],
            _sum: { amount: true },
            orderBy: { _sum: { amount: "desc" } },
            take: 1,
            where: whereClause,
          })
        : categoryGroups;
      const budget = Number(userBudget?.monthlyBudget || 0);
      const monthlyIncome = Number(totalIncome._sum.amount);
      const monthlyExpense = Number(totalExpense._sum.amount);
      const remaining_budget = budget - monthlyExpense;
      let burnPercentage: number | undefined;
      if (budget > 0) {
        burnPercentage = Number(((monthlyExpense / budget) * 100).toFixed(1));
      } else burnPercentage = 0;
      const categoryMap = new Map(categories.map((c) => [c.id, c.name]));
      const categorySummary = categoryGroups.map((group) => ({
        category: categoryMap.get(group.categoryId) || "Unknown",
        totalSpent: Number(group._sum?.amount ?? 0),
      }));
      const topGroup = topSpendingCategory[0];
      const topSpendingSummary = topGroup
        ? {
            name: categoryMap.get(topGroup.categoryId),
            totalSpent: Number(topGroup._sum?.amount ?? 0),
          }
        : null;
      const remainingBalance = monthlyIncome - monthlyExpense;
      return {
        totalIncome: monthlyIncome,
        totalExpense: monthlyExpense,
        remaining_balance: remainingBalance,
        budget_comparision: {
          monthly_budget: budget,
          actual_spending: monthlyExpense,
          difference: remaining_budget,
          spending_percentage: burnPercentage,
        },
        top_spending_category: topSpendingSummary,
        categorySpending: categorySummary,
      };
    },
    { ttlSec: CACHE_TTL.ANALYTICS_SEC, l1TtlMs: CACHE_TTL.ANALYTICS_L1_MS },
  );
};
