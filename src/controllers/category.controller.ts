import { Request, Response } from "express";
import {
  createCategory,
  getAllCategories,
  updateCategory,
  deleteCategory,
} from "../services/category.service";
import { catchAsync } from "../utils/catch.async";
import { CategorySchema } from "../schemas/category.schema";
import { appError } from "../utils/appError";
export const newCategory = catchAsync(async (req: Request, res: Response) => {
  const validData=CategorySchema.parse(req.body);
  const newCategory = await createCategory(validData);
  res.status(201).json({
    success: true,
    message: "category created successfully",
    data: newCategory,
  });
});
export const getAllCategory = catchAsync(
  async (req: Request, res: Response) => {
    const categories = await getAllCategories();
    res.status(200).json({
      success: true,
      message: "categories retrieved successfully",
      data: categories,
    });
  },
);
export const updateCategories = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const cid = Number(id);
    if(!Number.isInteger(cid)||cid<=0){
      throw new appError("Invalid category id",400);
    }
    const validData=CategorySchema.parse(req.body);
    const { name } = validData;
    const updatedCategory = await updateCategory(cid, name);
    res.status(200).json({
      success: true,
      message: "category updated successfully",
      data: updatedCategory,
    });
  },
);
export const deleteCategories = catchAsync(
  async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if(!Number.isInteger(id)||id<=0){
      throw new appError("Invalid category id",400);
    }
    await deleteCategory(id);
    res.status(204).send();
  },
);
