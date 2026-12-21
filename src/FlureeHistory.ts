// A predicate-only index scan can skip both events when a fact disappears within
// one indexing interval. Match the event first, then filter its predicate IRI.
// Keep @t and @op on that same pattern, including for IRI-valued objects.
const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const event = { "@id": "?m", "?p": { "@value": "?value", "@t": "?t", "@op": "?op" } };
const type = `(= ?p <${RDF_TYPE}>)`;
const message = `(and ${type} (isIRI ?value) (= ?value <${BUS}Message>))`;
const route = `(or (= ?p <${BUS}id>) (= ?p <${BUS}from>) (= ?p <${BUS}to>))`;
const datatype = ["bind", "?datatype", "(datatype ?value)"];
const routeColumns = ["?m", "?p", "?value", "?t", "?op", "?datatype"];

export const assertions = (field: "json" | "to") => [
  { "@id": "?m", "?p": { "@value": `?${field}`, "@t": "?t", "@op": true } },
  ["filter", `(= ?p <${BUS}${field}>)`],
];

export const signedCarriers = {
  select: ["?m", "?json", "?t", "?op"],
  where: [
    { "@id": "?m", "?p": { "@value": "?json", "@t": "?t", "@op": "?op" } },
    ["filter", `(= ?p <${BUS}json>)`],
  ],
};

export const messageTypes = { select: ["?m", "?t", "?op"], where: [event, ["filter", message]] };
export const routingEvents = {
  select: routeColumns,
  where: [event, ["filter", route], datatype],
};
export const changedRoutes = {
  selectDistinct: ["?m", "?t"],
  where: [event, ["filter", route]],
};

// Evaluate the two sets independently. Feeding subjects into an ungrouped
// event scan can repeat that scan for every message in a busy transaction.
const events = {
  select: [...routeColumns, "?isType"],
  where: [event, ["filter", `(or ${message} ${route})`], datatype, ["bind", "?isType", type]],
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

/** Each arm starts independently. The guard scans both signs even on untyped subjects. */
export const mailboxEvents = (guardAfter?: number) => {
  const arms: unknown[] = [candidateEvents.where, [["query", signedCarriers]]];
  if (guardAfter !== undefined) {
    const guard = {
      selectDistinct: ["?guardM", "?t"],
      where: [
        { ...event, "@id": "?guardM" },
        ["filter", route],
        ["filter", `(> ?t ${guardAfter})`],
      ],
    };
    arms.push([["query", guard]]);
  }
  return {
    select: [...candidateEvents.select, "?json", ...(guardAfter === undefined ? [] : ["?guardM"])],
    where: [["union", ...arms]],
  };
};
