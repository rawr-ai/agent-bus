# Mailbox

Own attention, reads, peek, waits, acknowledgement and replay in this module.
Use the writer's mailbox capabilities. Each inspection, read pass and ACK
takes the shared exclusive address permit once. Release it between wait
passes and check ownership and the read ID again on each pass.

Reconstruct replay at its original cut under the recorded subscription.
Fence a fresh ACK on the peek's own cut. Preserve the recovery ID if
expiry interrupts a possible commit. Never advance on incomplete evidence.
