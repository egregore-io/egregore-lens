import { describe, expect, it } from "vitest";
import { formatExternalReporterLabel, readExternalReporter, readJiraDeleted, readJiraLink } from "./readJiraLink";

const valid = {
  issueKey: "DEMO-45",
  url: "https://example-fake.atlassian.net/browse/DEMO-45",
  syncState: "synced",
  lastSyncedAt: 1_765_000_000_000,
};

describe("readJiraLink", () => {
  it("reads a valid nested link", () => {
    expect(readJiraLink({ metadata: { jira: valid } })).toEqual(valid);
    expect(readJiraLink({ metadata: { jira: { ...valid, syncState: "error", error: "Jira said no" } } }))
      .toEqual({ ...valid, syncState: "error", error: "Jira said no" });
  });

  it("reads a link stored as a JSON string and treats null optionals as absent", () => {
    const encoded = JSON.stringify({ issueKey: "DEMO-7", url: valid.url, syncState: "pending", lastSyncedAt: null, error: null });
    expect(readJiraLink({ metadata: { jira: encoded } }))
      .toEqual({ issueKey: "DEMO-7", url: valid.url, syncState: "pending" });
  });

  it("returns null when the ticket is not linked", () => {
    expect(readJiraLink(undefined)).toBeNull();
    expect(readJiraLink(null)).toBeNull();
    expect(readJiraLink({})).toBeNull();
    expect(readJiraLink({ metadata: {} })).toBeNull();
    expect(readJiraLink({ metadata: { jira: null } })).toBeNull();
    expect(readJiraLink({ metadata: null })).toBeNull();
  });

  it.each([
    ["metadata is an array", { metadata: [valid] }],
    ["jira is a number", { metadata: { jira: 45 } }],
    ["jira is an array", { metadata: { jira: [valid] } }],
    ["jira is broken JSON", { metadata: { jira: "{\"issueKey\":" } }],
    ["jira JSON is not an object", { metadata: { jira: "\"DEMO-45\"" } }],
    ["missing key", { metadata: { jira: { ...valid, issueKey: undefined } } }],
    ["lowercase key", { metadata: { jira: { ...valid, issueKey: "demo-45" } } }],
    ["key without number", { metadata: { jira: { ...valid, issueKey: "DEMO-" } } }],
    ["key as number", { metadata: { jira: { ...valid, issueKey: 45 } } }],
    ["javascript url", { metadata: { jira: { ...valid, url: "javascript:alert(1)" } } }],
    ["relative url", { metadata: { jira: { ...valid, url: "/browse/DEMO-45" } } }],
    ["missing url", { metadata: { jira: { ...valid, url: undefined } } }],
    ["unknown sync state", { metadata: { jira: { ...valid, syncState: "done" } } }],
    ["string time", { metadata: { jira: { ...valid, lastSyncedAt: "yesterday" } } }],
    ["NaN time", { metadata: { jira: { ...valid, lastSyncedAt: Number.NaN } } }],
    ["negative time", { metadata: { jira: { ...valid, lastSyncedAt: -1 } } }],
    ["error not a string", { metadata: { jira: { ...valid, error: { message: "x" } } } }],
  ])("fails closed when %s", (_label, item) => {
    expect(readJiraLink(item as { metadata?: unknown })).toBeNull();
  });

  it("never throws on hostile getters", () => {
    const metadata = {};
    Object.defineProperty(metadata, "jira", { get() { throw new Error("boom"); }, enumerable: true });
    expect(readJiraLink({ metadata })).toBeNull();
  });

  it("reads conflict, external reporter (ignoring non-https avatar), and deleted metadata", () => {
    const link = readJiraLink({
      metadata: {
        jira: {
          ...valid,
          syncState: "error",
          conflict: {
            detectedAt: 123,
            issueKey: "DEMO-45",
            fields: { title: { local: "A", remote: "B" } },
          },
          externalReporter: {
            source: "jira",
            site: "https://example-fake.atlassian.net",
            accountId: "acc-1",
            displayName: "Maya Chen",
            avatarUrl: "javascript:alert(1)",
          },
        },
      },
    });
    expect(link?.conflict?.fields.title).toEqual({ local: "A", remote: "B" });
    expect(link?.externalReporter).toEqual({
      source: "jira",
      site: "https://example-fake.atlassian.net",
      accountId: "acc-1",
      displayName: "Maya Chen",
    });
    expect(formatExternalReporterLabel(link?.externalReporter)).toBe("Maya Chen, Jira");
    expect(readExternalReporter({
      metadata: {
        externalReporterSource: "jira",
        externalReporterSite: "https://example-fake.atlassian.net",
        externalReporterAccountId: "acc-2",
        externalReporterName: "Alex Rivera",
      },
    })?.displayName).toBe("Alex Rivera");
    expect(readJiraDeleted({ metadata: { jiraDeletedKey: "DEMO-99", jiraDeletedAt: 42 } })).toEqual({
      issueKey: "DEMO-99",
      deletedAt: 42,
    });
  });
});
