import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Delivery, Sample, SampleRequest, Subscription, Ticket, WatchAddress } from "../model/dto";

export const prepare = oc
  .errors({ FORBIDDEN: { message: "Watch preparation refused." } })
  .input(standard(WatchAddress))
  .output(standard(Ticket));

export const subscribe = oc.input(standard(WatchAddress)).output(standard(Subscription));

export const delivery = oc.input(standard(WatchAddress)).output(standard(Delivery));

export const sample = oc.input(standard(SampleRequest)).output(standard(Sample));
