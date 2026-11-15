import { z } from "zod";

export const identifierSchema = z.string().min(1).max(512);
export const timestampSchema = z.number().int().nonnegative();
export const cursorSchema = z.number().int().nonnegative();
