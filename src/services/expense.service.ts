import { ExpenseModel } from "../../prisma/generated/prisma/models/Expense";
import { appError } from "../utils/appError";
import { prisma } from "../config/lib";
import { cache } from "../config/cache";
import {
  CACHE_KEYS,
  CACHE_TTL,
  hashQueryParams,
  invalidateExpenseCaches,
} from "../config/cache-keys";
import { serializePrismaResult } from "../utils/prisma-serializer";
import { getAllCategories } from "./category.service";
import {
  expenseInputType,
  ExpenseQueryType,
  expenseUpdateType,
} from "../schemas/expense.schema";
async function createExpense(
  data: expenseInputType,
  uid: string,
): Promise<ExpenseModel> {
  if (!data) {
    throw new appError("missing expected field(s)!", 400);
  }
  const categories = await getAllCategories();
  const checkCategory = categories.find((c) => c.id === data.categoryId);
  if (!checkCategory) {
    throw new appError("Category not found!", 404);
  }
  const newExpense = await prisma.expense.create({
    data: {
      ...data,
      date: new Date(data.date),
      userId: uid,
    },
  });
  await invalidateExpenseCaches(uid);
  return newExpense;
}
async function getExpense(filters: ExpenseQueryType, uid: string | undefined) {
  const {
    id,
    search,
    category,
    limit,
    page,
    endDate,
    startDate,
    maxAmount,
    minAmount,
  } = filters;
  const take = Number(limit);
  const pageNum = Math.max(1, Number(page));
  const skip = (pageNum - 1) * take;

  const loadExpenses = async () => {
    //define where clause for reuse in query
    const whereCondition = {
      id: id,
      userId: uid,
      category: category
        ? {
            name: { equals: category, mode: "insensitive" as const },
          }
        : undefined,
      title: search
        ? {
            contains: search,
            mode: "insensitive" as const,
          }
        : undefined,
      date:
        startDate || endDate
          ? {
              gte: startDate ? new Date(startDate) : undefined,
              //the endDate doesn't filter by exact date due to timezoned date input
              lte: endDate ? new Date(endDate) : undefined,
            }
          : undefined,
      amount:
        minAmount || maxAmount
          ? {
              gte: minAmount,
              lte: maxAmount,
            }
          : undefined,
    };
    const [expenses, pageRecords] = await Promise.all([
      prisma.expense.findMany({
        where: whereCondition,
        skip: skip,
        take: take,
        orderBy: { date: "desc" },
      }),
      prisma.expense.count({ where: whereCondition }),
    ]);

    return serializePrismaResult({ expenses, pageRecords });
  };

  if (!uid || search || pageNum > 10) {
    return loadExpenses();
  }

  const [expVer, catVer] = await Promise.all([
    cache.getVersion(CACHE_KEYS.expVer(uid)),
    cache.getVersion(CACHE_KEYS.CATEGORIES_VER),
  ]);
  const queryHash = hashQueryParams({
    id,
    category,
    limit: take,
    page: pageNum,
    startDate,
    endDate,
    minAmount,
    maxAmount,
  });
  return cache.getOrLoad(
    CACHE_KEYS.expenseList(uid, expVer, catVer, queryHash),
    loadExpenses,
    {
      ttlSec: CACHE_TTL.EXPENSE_LIST_SEC,
      l1TtlMs: CACHE_TTL.EXPENSE_LIST_L1_MS,
    },
  );
}
async function updateExpense(
  data: Partial<expenseUpdateType>,
  id: number,
  uid: string,
): Promise<ExpenseModel> {
  const checkExpense = await prisma.expense.findUnique({
    where: { id: id, userId: uid },
  });
  if (!checkExpense) {
    throw new appError("Expense not found!", 404);
  }
  if (data.date) {
    data.date = new Date(data.date);
  }

  const updatedExpense = await prisma.expense.update({
    where: { id: id, userId: uid },
    data,
  });
  await invalidateExpenseCaches(uid);
  return updatedExpense;
}

async function deleteExpense(id: number, uid: string): Promise<ExpenseModel> {
  const checkExpense = await prisma.expense.findUnique({
    where: { id: id, userId: uid },
  });
  if (!checkExpense) {
    throw new appError("Expense to delete not found!", 404);
  }
  const deletedExpense = await prisma.expense.delete({
    where: { id: id, userId: uid },
  });
  await invalidateExpenseCaches(uid);
  return deletedExpense;
}
export { createExpense, getExpense, updateExpense, deleteExpense };
