import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

const readInput = Type.Object(
  {
    address: Type.String({ description: "Address whose unread mail is being read." }),
    session: Type.Optional(Type.String({ description: "Session that owns the address." })),
    readId: Type.Optional(
      Type.String({ description: "Lowercase UUIDv7 used to record or replay the acknowledgement." })
    ),
    peek: Type.Optional(
      Type.Boolean({ description: "Return the batch without acknowledging it." })
    ),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, description: "Maximum messages, with whole commits only." })
    ),
    maxResultBytes: Type.Optional(
      Type.Integer({ minimum: 1, description: "Byte allowance for the complete result carrier." })
    ),
  },
  { additionalProperties: false }
);

// Only public fields cross the service boundary. Stored routing and session data stay private.
const message = Type.Object({
  id: Type.String({ description: "Message ID, used as replyTo in a reply." }),
  ts: Type.String({ description: "When the message was written." }),
  from: Type.String({ description: "Sender's address." }),
  to: Type.Immutable(Type.Array(Type.String(), { description: "Recipients and routes." })),
  kind: Type.Union([Type.Literal("message"), Type.Literal("presence")], {
    description: "Message or presence announcement.",
  }),
  subject: Type.Optional(Type.String({ description: "Message subject line." })),
  body: Type.String({ description: "Message text." }),
  replyTo: Type.Optional(Type.String({ description: "ID of the message this answers." })),
});

const receipt = Type.Object(
  {
    readId: Type.String({ description: "ID of the recorded or proposed acknowledgement." }),
    from: Type.Integer({ description: "Mailbox position before the batch." }),
    through: Type.Integer({ description: "Mailbox position through the batch." }),
    replayed: Type.Boolean({ description: "Whether the call replayed an existing receipt." }),
    basis: Type.Optional(
      Type.Object(
        {
          ledger: Type.String({ description: "Ledger incarnation pinned by the peek." }),
          t: Type.Integer({ description: "Commit position pinned by the peek." }),
        },
        { description: "Pinned ledger cut for a fresh peek." }
      )
    ),
    served: Type.Optional(
      Type.Object(
        {
          count: Type.Integer({ description: "Number of messages served." }),
          digest: Type.String({ description: "Digest of the ordered message IDs." }),
        },
        { description: "Evidence of what a fresh peek served." }
      )
    ),
  },
  { description: "Recorded acknowledgement or proposed receipt for a nonempty peek." }
);

const messages = Type.Immutable(
  Type.Array(message, { description: "Complete batch of messages." })
);
const readOutcome = Type.Object({
  messages,
  receipt: Type.Optional(receipt),
  nextReadId: Type.String({ description: "Fresh UUIDv7 for the next read." }),
});

export const read = oc.input(standard(readInput)).output(standard(readOutcome));
