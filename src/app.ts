import express, { Request, Response } from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import cors from "cors";
import morgan from "morgan";
import { globalLimiter } from "./utils/rate.limiter";
import authRoutes from "./routes/auth.routes";
import userRoutes from "./routes/user.routes";
import categoryRoutes from "./routes/category.routes";
import expenseRoutes from "./routes/expense.routes";
import incomeRoutes from "./routes/income.routes";
import analyticsRoute from "./routes/analytics.routes";
import { globalErrorHandler } from "./middleware/error.guard";
import { appError } from "./utils/appError";
import { prisma } from "./config/lib";
export function resolveTrustProxy(
  raw: string | undefined = process.env.TRUST_PROXY,
): boolean | number | string {
  if (!raw || raw === "false" || raw === "true") {
    return false;
  }
  const num = Number(raw);
  if (Number.isInteger(num) && num >= 0) {
    return num;
  }
  return raw;
}

const app = express();
app.set("trust proxy", resolveTrustProxy());
app.use(express.json());
app.use(helmet());
app.use(cors()); // or cors({ origin: "http://localhost:3000" }) for specific origin of frontend
if (process.env.NODE_ENV !== "production") {
  app.use(morgan("dev"));
}
app.use(cookieParser());
//server status routes (exempt from globalLimiter)
app.get("/health", async (req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      message: "Server is running",
      database: "connected",
    });
  } catch {
    res.status(503).json({
      message: "Service unavailable",
      database: "disconnected",
    });
  }
});
app.get("/start", (req: Request, res: Response) => {
  res.status(200).json({
    message: "welcome to student expense tracker API",
  });
});

app.use(globalLimiter);
app.use("/api/v1", (req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});
//defined routes
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/categories", categoryRoutes);
app.use("/api/v1/expenses", expenseRoutes);
app.use("/api/v1/income", incomeRoutes);
app.use("/api/v1/analytics", analyticsRoute);
app.use((req, res, next) => {
  next(new appError(`Can't find ${req.originalUrl} on this server`, 404));
});
app.use(globalErrorHandler);
export default app;
