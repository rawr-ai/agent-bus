# Mailbox

The coordination resource supplies the same Bus instance to read and delivery.
Delegate ownership, acknowledgement, replay, and exclusion to Bus. Call the
delivery queue only inside the callback Bus accepts for the current holding.
The enqueue capability comes from trusted in-process invocation context.
