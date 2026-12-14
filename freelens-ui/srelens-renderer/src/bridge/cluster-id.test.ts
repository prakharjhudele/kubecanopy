import { describe, expect, it } from "vitest";
import { clusterIdForContextKey } from "./cluster-id";

describe("clusterIdForContextKey", () => {
  it("derives a hostname-safe id from the srelens context key", () => {
    const id = clusterIdForContextKey("/home/user/.kube/config#prod%2Feast");

    expect(id).toMatch(/^ctx[0-9a-f]{16}$/);
    expect(id).not.toMatch(/[A-Z#/%]/);
  });

  it("is deterministic and distinguishes keys", () => {
    expect(clusterIdForContextKey("a#b")).toBe(clusterIdForContextKey("a#b"));
    expect(clusterIdForContextKey("a#b")).not.toBe(clusterIdForContextKey("a#c"));
  });
});
