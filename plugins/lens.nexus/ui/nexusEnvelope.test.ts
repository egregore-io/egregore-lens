import { describe, expect, it } from "vitest";
import { nexusEnvelopeAt, parseNexusSegments } from "./nexusEnvelope";

const record = (sender: string, body: string) => `<nexus from="${sender}" scope="dm">${body}</nexus>`;
const batch = (records: string[], count?: number) =>
  [count === undefined ? "<nexus-batch>" : `<nexus-batch total="${count}">`, ...records, "</nexus-batch>"].join("\n");

describe("verbatim batch framing", () => {
  const example = batch([record("Bob", "first"), record("Sue", "second")], 2);
  it.each([
    "Mention </nexus-batch> and <nexus> here",
    `Use <nexus> before this example:\n${example}\nDone.`,
    `Here are two examples:\n${record("Bob", "one")}\n${record("Sue", "two")}\nDone.`,
    "Already encoded: &lt;nexus&gt; &amp; <unrelated/>",
  ])("keeps the whole payload and the real sibling: %s", body => {
    const input = batch([record("PA", body), record("Sam", "next")], 2);
    expect(nexusEnvelopeAt(input, 0)?.blocks.map(item => [item.from, item.body])).toEqual([["PA", body], ["Sam", "next"]]);
  });

  it("uses the single declared record even when its text quotes the compact sibling separator", () => {
    const body = 'The separator is </nexus><nexus from="Sam"> in compact batches.';
    expect(nexusEnvelopeAt(batch([record("PA", body)], 1), 0)?.blocks).toMatchObject([{ from: "PA", body }]);
  });

  it("retains the uncounted lookahead alongside durable deliveries", () => {
    const note = '<nexus from="nexus" kind="notification" scope="dm" id="">… more messages waiting (next id: m_2)</nexus>';
    const input = batch([record("PA", "hi"), note], 1);
    expect(nexusEnvelopeAt(input, 0)?.blocks.map(item => item.from)).toEqual(["PA", "nexus"]);
  });

  it("never promotes a nested example to satisfy a malformed declared count", () => {
    const body = [record("Bob", "one"), record("Sue", "two")].join("\n");
    const broken = batch([record("PA", body)], 2);
    expect(nexusEnvelopeAt(broken, 0)).toBeNull();
  });

  it("keeps a quoted lookahead notice in its sender's message", () => {
    const example = record("Bob", "one") + '<nexus from="nexus" kind="notification" scope="dm" id="">example</nexus>';
    const input = batch([record("PA", example)], 1);
    expect(nexusEnvelopeAt(input, 0)?.blocks.map(item => item.body)).toEqual([example]);
  });

  it("preserves the turn when two indistinguishable wrapper ends would change who said the remaining text", () => {
    const body = "Look at this suffix:</nexus>\n</nexus-batch>\nStill writing.";
    const input = batch([record("PA", body)], 1);
    expect(nexusEnvelopeAt(input, 0)).toBeNull();
    expect(parseNexusSegments(input)).toEqual([{ type: "text", text: input }]);
  });

  it.each([record("Sam", "hi"), '<nexus\nfrom="Sam">hi</nexus>'])("leaves incomplete legacy records whole: %s", next => {
    const broken = batch(['<nexus from="PA">unfinished', next]);
    expect(nexusEnvelopeAt(broken, 0)).toBeNull();
    expect(parseNexusSegments(broken)).toEqual([{ type: "text", text: broken }]);
  });
});
