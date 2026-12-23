# Wake

Only the local trigger runs reconciliation. One pass uses the same writer as
mailbox reads. Keep per-address retry state across passes and native queue
handles scoped to the existing delivery algorithm.
