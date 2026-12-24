/** Maximum wait in seconds for new mail or a wake. */
export const MAX_WAIT_SECONDS = 50;

/** One saved-query call, including its wait for the query permit and both ledger pins. */
export const SAVED_QUERY_DEADLINE_SECONDS = 15;

/**
 * The most bytes one new message's full v1 public carrier may take: every creator of a message
 * entry (publish, directory and bulletin notices) checks it before its single write, so any one
 * commit fits a reader whose result budget is at least this plus the maximum receipt overhead (a
 * peek's receipt also names its ledger and served digest). Stored entries are never re-checked.
 */
export const MAX_ENTRY_CARRIER_BYTES = 1_048_576;

/** The largest JSON array of listed wake-notice rows. A publish receipt must fit after the write. */
export const WAKE_LISTED_BYTES = 4096;

/** The longest joined working directory, which every later entry from the address records. */
export const MAX_ORIGIN_CWD_BYTES = 4096;

/**
 * The most UTF-8 bytes one full-text-indexed value may hold: a message's body or subject, or a
 * presence's generated body. The FTA1 encoder writes each term's byte length and each value's
 * distinct-term count as unchecked 16-bit numbers (docs/platforms/fluree.md#full-text-search).
 * Either past 65,535 corrupts the index. Lowercasing grows text at most 1.5
 * times, so a value of 32,768 bytes indexes as at most 49,152: no term can reach 65,536 bytes,
 * and it holds at most about 24,576 tokens; stopwords only delete and stemming never lengthens a
 * long term.
 */
export const MAX_INDEXED_FIELD_BYTES = 32_768;
