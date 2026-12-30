import { describe, expect, it } from "vitest";
import { startsWithMention, threadRecipients } from "./recipients";

const owner = { id: "a", name: "Lee" };
const kim = { id: "b", name: "Kim" };
const ray = { id: "c", name: "Ray Yu" };
const options = {
  owner,
  live: [owner, kim, ray],
  identity: (item: typeof owner) => item.id,
  label: (item: typeof owner) => item.name,
};

describe("thread recipients for one authored entry", () => {
  it("defaults to the owner only, or saves without delivery when there is none", () => {
    expect(threadRecipients("Hello", options).targets).toEqual([owner]);
    expect(threadRecipients("Hello", { ...options, owner: null }).targets).toEqual([]);
  });

  it("replaces the default with one leading name", () => {
    expect(threadRecipients("@Kim hello", options)).toEqual({ targets: [kim], errors: [], includeOwner: false });
  });

  it("replaces the default with several leading names and adds later names once", () => {
    expect(threadRecipients(" \n @Ray Yu @KIM check with @Kim", options).targets).toEqual([ray, kim]);
    expect(threadRecipients("@Kim check with @Ray Yu", options).targets).toEqual([kim, ray]);
  });

  it("adds a later mention to the owner and starts fresh on the next entry", () => {
    expect(threadRecipients("Please ask @kim.", options).targets).toEqual([owner, kim]);
    expect(threadRecipients("Thanks", options).targets).toEqual([owner]);
  });

  it("keeps the exact owner when named explicitly and deduplicates by identity", () => {
    const live = [...options.live, { ...kim, name: "K" }, { ...owner, id: "other" }];
    expect(threadRecipients("@Kim with @Lee and @K", { ...options, live }).targets).toEqual([owner, kim]);
  });

  it("never redirects an unavailable owner to a replacement with the same name", () => {
    const live = [{ ...owner, id: "other" }];
    expect(threadRecipients("@Lee", { ...options, owner: null, ownerLabel: owner.name, live }).targets).toEqual([]);
  });

  it("reports unknown or ambiguous leading names without falling back to the owner", () => {
    const live = [...options.live, { ...kim, id: "other" }];
    const result = threadRecipients("@Missing @Kim ask @Ray Yu", { ...options, live });
    expect(result.targets).toEqual([ray]);
    expect(result.errors.map(error => error.name)).toEqual(["Missing", "Kim"]);
    expect(result.includeOwner).toBe(false);
  });

  it("uses chip boundaries for punctuation and emails", () => {
    expect(startsWithMention(" \t@Ray Yu.", ["Ray Yu"])).toBe(true);
    expect(startsWithMention("@Kim.ops@host")).toBe(false);
    expect(threadRecipients("name@Kim (@Kim)", options).targets).toEqual([owner, kim]);
  });
});

describe("explicit replies", () => {
  const answered = { author: kim, recipients: [ray] };
  it("keeps a required owner for new notes only, and replaces reply target on leading mention", () => {
    const required = { ...options, ownerPolicy: "required" as const };
    expect(threadRecipients("@Ray Yu", required).targets).toEqual([owner, ray]);
    expect(threadRecipients("@Ray Yu", { ...required, reply: answered }).targets).toEqual([ray]);
    expect(threadRecipients("@Kim", { ...required, reply: { author: "self", recipients: [ray] } }).targets).toEqual([kim]);
  });

  it("addresses the author without copying the subject owner", () => {
    expect(threadRecipients("thanks", { ...options, reply: answered }).targets).toEqual([kim]);
  });
  it("replaces the reply author when text starts with a mention, adding later mentions", () => {
    expect(threadRecipients("@Ray Yu ask @Kim and @Lee", { ...options, reply: answered }).targets).toEqual([ray, kim, owner]);
    expect(threadRecipients("ask @Ray Yu too", { ...options, reply: answered }).targets).toEqual([kim, ray]);
  });
  it("addresses the owner when answering them, and replaces with a leading mention", () => {
    expect(threadRecipients("@Kim", { ...options, reply: { author: owner, recipients: [] } }).targets).toEqual([kim]);
    expect(threadRecipients("thanks @Kim", { ...options, reply: { author: owner, recipients: [] } }).targets).toEqual([owner, kim]);
  });
  it("replaces the answered entry's recipients when a self-reply starts with a mention", () => {
    expect(threadRecipients("@Ray Yu", { ...options, reply: { author: "self", recipients: [kim, ray] } }).targets).toEqual([ray]);
  });
  it("does not default an unaddressed self-reply to the owner", () => {
    expect(threadRecipients("more", { ...options, reply: { author: "self", recipients: [] } }).targets).toEqual([]);
  });
  it("preserves reserved unavailable owner identity on a leading reply mention instead of matching a live namesake", () => {
    const namesake = { id: "different-id", name: "nel" };
    const result = threadRecipients("@nel", {
      owner: null,
      ownerLabel: "nel",
      reply: answered,
      live: [kim, ray, namesake],
      label: (t) => t.name,
      identity: (t) => t.id,
    });
    expect(result.targets).toEqual([]);
    expect(result.includeOwner).toBe(true);
    expect(result.errors).toEqual([]);
  });
});
