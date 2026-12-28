import { catchAsync } from "../utils/catch.async";
import { appError } from "../utils/appError";
import { Request, Response } from "express";
import {
  addIncome,
  getIncomeByFilter,
  updateIncome,
  deleteIncome,
} from "../services/income.service";
import { incomeInput, incomeQuerySchema,incomeUpdateSchema } from "../schemas/income.schema";
import { serializePrismaResult } from "../utils/prisma-serializer";

const addIncomeController = catchAsync(async (req: Request, res: Response) => {
  const id = req.user?.tokenUserId!;
  const validData=incomeInput.parse(req.body);
  const income = await addIncome(validData, id);
  res.status(201).json({
    success: true,
    data: serializePrismaResult(income),
  });
});
const getIncomeController = catchAsync(async (req: Request, res: Response) => {
  const id = req.user?.tokenUserId;
  const validFilter = incomeQuerySchema.parse(req.query);
  const incomes = await getIncomeByFilter(validFilter, id);
  res.status(200).json({
    success: true,
    message: "income(s) retrieved successfully",
    result: incomes.length,
    data: serializePrismaResult(incomes),
  });
});
const updateIncomeController = catchAsync(
  async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if(!Number.isInteger(id)||id<=0){
      throw new appError("Invalid income id",400);
    }
    const uid = req.user?.tokenUserId!;
    const validData=incomeUpdateSchema.parse(req.body);
    if (Object.keys(validData).length === 0) {
      return res.status(200).json({
        success: true,
        message: "No changes to update",
      });
    }
    const updatedIncome = await updateIncome(validData, id, uid);
    res.status(200).json({
      success: true,
      message: "income updated successfully",
      data: serializePrismaResult(updatedIncome),
    });
  },
);
const deleteIncomeController = catchAsync(
  async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if(!Number.isInteger(id)||id<=0){
      throw new appError("Invalid income id",400);
    }
    const uid = req.user?.tokenUserId!;
    await deleteIncome(id, uid);
    res.status(204).send();
  },
);
export {
  addIncomeController,
  getIncomeController,
  updateIncomeController,
  deleteIncomeController,
};
