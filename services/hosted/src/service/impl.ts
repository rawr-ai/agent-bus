import { implement } from "@orpc/server";
import type { Context } from "./base";
import { contract } from "./contract";

export const impl = implement(contract).$context<Context>();
export const service = impl;
