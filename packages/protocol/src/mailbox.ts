import { Schema } from "effect";
import { MAX_WAIT_SECONDS } from "./limits.ts";
import { Message } from "./messages.ts";
import { Address, ConversationMessage, Messages, Session } from "./participant.ts";

/** A read id: a lowercase UUIDv7, always 36 ASCII characters. */
export const READ_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ReadId = Schema.String.check(Schema.isPattern(READ_ID));
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const NextReadId = ReadId.annotate({
  description:
    "A fresh id for your next bus_read or bus_wait: pass it as readId, so a lost result can be recovered by repeating that call unchanged.",
});
const receiptFields = {
  readId: ReadId.annotate({
    description:
      "The id the acknowledgement is recorded under: yours, or one the bus chose when you gave none.",
  }),
  from: Position.annotate({ description: "The read position the batch was read from." }),
  through: Position.annotate({
    description: "The read position just past the batch: where the next read starts.",
  }),
  replayed: Schema.Boolean.annotate({
    description:
      "true when this call returned an already recorded batch and wrote nothing; false when the batch is newly acknowledged, or, for a peek, not yet.",
  }),
};
const peekFields = {
  basis: Schema.Struct({
    ledger: Schema.String.annotate({ description: "The ledger incarnation the peek read." }),
    t: Position.annotate({ description: "The ledger position the peek read at." }),
  }).annotate({ description: "Peek only: where the peek read, for bus_ack to check." }),
  served: Schema.Struct({
    count: Position.annotate({ description: "How many messages the peek returned." }),
    digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).annotate({
      description: "The SHA-256 of the JSON array of their ids, in order.",
    }),
  }).annotate({ description: "Peek only: exactly what the peek served, for bus_ack to check." }),
};
const ReadReceipt = Schema.Struct({
  ...receiptFields,
  basis: Schema.optionalKey(peekFields.basis),
  served: Schema.optionalKey(peekFields.served),
}).annotate({
  description:
    "Present whenever messages are: the batch's recorded or proposed acknowledgement. Absent from an older server, which ignores readId and peek and consumes the mail.",
});
export const ReadResult = Schema.Struct({
  ...Messages.fields,
  receipt: Schema.optionalKey(ReadReceipt),
  nextReadId: NextReadId,
});
const PeekReceipt = Schema.Struct({
  readId: receiptFields.readId,
  from: receiptFields.from,
  through: receiptFields.through,
  replayed: Schema.optionalKey(receiptFields.replayed),
  basis: peekFields.basis,
  served: peekFields.served,
}).annotate({ description: "The receipt a bus_read with peek: true returned, unchanged." });

/** Both v1 MCP copies of an empty inbox with its 36-character nextReadId. */
export const MIN_READ_RESULT_BYTES = 216;
const ReadResultBytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_READ_RESULT_BYTES));
const ReadAllowance = ReadResultBytes.annotate({
  description: `UTF-8 JSON byte allowance for both text and structured copies, receipt and nextReadId. Admission conservatively counts origin even though the inbox omits it. Whole oldest messages only; if the first commit cannot fit, the call names the required allowance without advancing. Minimum ${MIN_READ_RESULT_BYTES}.`,
});

const readFields = {
  address: Address,
  session: Session,
  readId: Schema.optionalKey(
    ReadId.annotate({
      description:
        "A lowercase UUIDv7 naming this read, normally the last result's nextReadId. A read that returns mail records its acknowledgement under it; the same holding calling again with it, in the same run, gets that batch back and writes nothing. A read that returns nothing does not use it. A readId recorded before a leave and rejoin, a replay or a takeover is refused.",
    })
  ),
};

export const ATTENTION_ITEMS = 5;
export const ATTENTION_BYTES = 2 * 1024 * 1024;

export const AttentionInput = Schema.Struct({
  address: Address,
  session: Session,
  before: Schema.optionalKey(
    Message.fields.id.annotate({
      description:
        "Exclusive id of a matching message still unread by this owner, normally the last result's nextBefore. Omit to start from newest.",
    })
  ),
});

export const AttentionResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      reason: Schema.Literals(["direct", "pierce"]),
      message: ConversationMessage,
    })
  ),
  nextBefore: Schema.optionalKey(Message.fields.id),
});

export const ReadInput = Schema.Struct({
  ...readFields,
  peek: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Return the unread mail and a receipt, writing nothing: the mail stays unread until bus_ack acknowledges that receipt.",
    })
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description:
        "The most messages to return, oldest first; the rest stay unread. A commit group is never split, so a group larger than the limit is refused without advancing the cursor. Defaults to all of them.",
    })
  ),
  maxResultBytes: Schema.optionalKey(ReadAllowance),
});

export const WaitInput = Schema.Struct({
  ...readFields,
  peek: Schema.optionalKey(
    Schema.Literal(false).annotate({
      description:
        "Not available on bus_wait, which always marks what it returns read; true is refused with nothing read. Use bus_read with peek: true instead.",
    })
  ),
  timeoutSeconds: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_WAIT_SECONDS })).annotate({
      description: `Seconds to wait, 0 to ${MAX_WAIT_SECONDS}; defaults to ${MAX_WAIT_SECONDS}.`,
    })
  ),
  maxResultBytes: Schema.optionalKey(ReadAllowance),
});

export const AckInput = Schema.Struct({ address: Address, session: Session, receipt: PeekReceipt });

export const AckResult = Schema.Struct({
  receipt: ReadReceipt.annotate({ description: "The acknowledgement now recorded." }),
  nextReadId: NextReadId,
});
