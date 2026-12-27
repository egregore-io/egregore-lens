import { expect, it } from "vitest";
import { agentFaceSeed, ticketOwnerDisplay } from "./ticketOwnerDisplay";

it("draws an agent's face from its name, and from its id only while nobody knows the name", () => {
  const id = "a_s_0123456789abcdef0123456789abcdef";
  const face = (owners: { id: string; label: string }[] | null) => agentFaceSeed(ticketOwnerDisplay(owners, id).name, id);
  expect(face([{ id, label: "Scout" }])).toBe("Scout");
  expect(face([])).toBe(id);
  expect(face(null)).toBe(id);
  expect(agentFaceSeed("", id)).toBe(id);
  expect(agentFaceSeed("Agent")).toBe("Agent");
});

it("resolves differently cased written names to the registered agent name and face", () => {
  const owners = [{ id: "a_s_11111111111111111111111111111111", label: "Scout" }];
  expect(ticketOwnerDisplay(owners, "scout")).toEqual({ name: "Scout", title: "Scout", unknown: false });
  expect(ticketOwnerDisplay(owners, "SCOUT")).toEqual({ name: "Scout", title: "Scout", unknown: false });
  expect(agentFaceSeed(ticketOwnerDisplay(owners, "scout").name)).toBe("Scout");
});
