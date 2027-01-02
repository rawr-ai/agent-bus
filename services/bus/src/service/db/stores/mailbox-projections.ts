// A predicate-only index scan can skip both events when a fact disappears within
// one indexing interval. Match the event first, then filter its predicate IRI.
// Keep @t and @op on that same pattern, including for IRI-valued objects.
const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const event = { "@id": "?m", "?p": { "@value": "?value", "@t": "?t", "@op": "?op" } };
const type = `(= ?p <${RDF_TYPE}>)`;
const message = `(and ${type} (isIRI ?value) (= ?value <${BUS}Message>))`;
const route = `(or (= ?p <${BUS}id>) (= ?p <${BUS}from>) (= ?p <${BUS}to>))`;
const carrier = `(= ?p <${BUS}json>)`;
// The independent carrier scan already returns every assertion. Only withdrawals
// need to travel with the routing evidence for a typed subject.
const evidence = `(or ${route} (and ${carrier} (= ?op false)))`;
const datatype = ["bind", "?datatype", "(datatype ?value)"];
const routeColumns = ["?m", "?p", "?value", "?t", "?op", "?datatype"];

export const assertions = (field: "json" | "to") => [
  { "@id": "?m", "?p": { "@value": `?${field}`, "@t": "?t", "@op": true } },
  ["filter", `(= ?p <${BUS}${field}>)`],
];

export const messageTypes = { select: ["?m", "?t", "?op"], where: [event, ["filter", message]] };
export const routingEvents = {
  select: routeColumns,
  where: [event, ["filter", evidence], datatype],
};
// A closed window skips the original type and carrier scans. Either sign of
// either event can invalidate a message even when its routing is unchanged.
const changed = ["filter", `(or ${message} ${route} ${carrier})`];
// A long unrestricted read needs the full multiset, including untyped events.
export const mailboxHistoryEvents = { select: routeColumns, where: [event, changed, datatype] };
export const changedRoutes = {
  selectDistinct: ["?m", "?t"],
  where: [event, changed],
};

// Evaluate the two sets independently. Feeding subjects into an ungrouped
// event scan can repeat that scan for every message in a busy transaction.
const events = {
  select: [...routeColumns, "?isType"],
  where: [event, ["filter", `(or ${message} ${evidence})`], datatype, ["bind", "?isType", type]],
};

// Only the subjects are distinct. Keep both signs and every routing value,
// even when the message was added and removed between index updates.
export const candidateEvents = {
  select: events.select,
  where: [
    ["query", events],
    ["query", { selectDistinct: ["?m"], where: messageTypes.where }],
  ],
};

export const carrierAssertions = { select: ["?m", "?json", "?t"], where: assertions("json") };

// Each branch starts from the range alone. The carrier subquery projects away
// its local predicate so only candidate rows bind the predicate column.
const evidenceArms = ["union", candidateEvents.where, [["query", carrierAssertions]]];
export const mailboxEvents = {
  select: [...candidateEvents.select, "?json"],
  where: [evidenceArms],
};

// Only the guard starts after the old head. Earlier events in the open
// window still belong to the independent candidate and carrier proofs.
export const advanceEvents = (priorHead: number) => {
  const guard = {
    selectDistinct: ["?guardM", "?t"],
    where: [{ ...event, "@id": "?guardM" }, changed, ["filter", `(> ?t ${priorHead})`]],
  };
  return {
    select: [...mailboxEvents.select, "?guardM"],
    where: [[...evidenceArms, [["query", guard]]]],
  };
};
