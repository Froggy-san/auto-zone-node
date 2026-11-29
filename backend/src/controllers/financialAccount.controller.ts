/**
 * FINANCIAL ACCOUNTS - where the garage's money rests.
 *
 * Mostly factory wiring, like suppliers and categories. The one hand-written
 * part is the refusal to DELETE, which is the same rule products follow:
 * every ledger row naming an account would keep its amount and lose the name
 * of where the money went, and no report could be rebuilt afterwards. An
 * account that is no longer used is CLOSED (`isActive: false`), which keeps
 * its history and takes it out of the picker.
 */
import { Request, Response } from "express";
import { AppError } from "../utils/appError";
import { catchAsync } from "../utils/catchAsync";
import { FinancialAccount } from "../models/financialAccount.model";
import { FinancialTransaction } from "../models/financialTransaction.model";
import { createOne, getAll, getOne, updateOne } from "../utils/controllerFactory";

export const getAllFinancialAccounts = getAll(FinancialAccount);
export const getFinancialAccount = getOne(FinancialAccount);
export const createFinancialAccount = createOne(FinancialAccount);
export const updateFinancialAccount = updateOne(FinancialAccount);

/**
 * THERE IS NO DELETE ROUTE, and this endpoint is what the absence points at.
 *
 * Closing is reversible and destroys nothing: the rows still name the account,
 * every past reconciliation still reads, and the only change is that no new
 * money can be recorded against it. Reopening is the same call with
 * `isActive: true` through the ordinary PATCH.
 *
 * An account with NO rows could in principle be deleted safely - but offering
 * that means an endpoint whose behaviour depends on data the admin cannot
 * see, which either succeeds or refuses depending on history they would have
 * to go and check. Closing always works and always means the same thing.
 */
export const closeFinancialAccount = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = req.params;

    const account = await FinancialAccount.findById(id);
    if (!account) throw new AppError("That financial account was not found", 404);

    if (!account.isActive) {
      throw new AppError(`"${account.name}" is already closed.`, 400);
    }

    /**
     * An UNCLEARED row is the one thing that genuinely blocks a close: a
     * cheque still outstanding on this account has to be cleared or bounced
     * against it, and both of those endpoints would then be writing to a
     * closed account. Nothing stops the admin closing it once they are
     * resolved.
     */
    const unresolved = await FinancialTransaction.countDocuments({
      account: account._id,
      clearingStatus: "pending",
    });

    if (unresolved > 0) {
      throw new AppError(
        `"${account.name}" still has ${unresolved} payment(s) waiting to clear. Clear or bounce them first, or they can never be resolved against a closed account.`,
        409,
      );
    }

    account.isActive = false;
    await account.save();

    return res.status(200).json({
      status: "success",
      message: `"${account.name}" is closed. Its history is unchanged and no new money can be recorded against it.`,
      data: { data: account },
    });
  },
);
