import { describe, expect, it } from "vitest";
import { PRODUCT } from "../src/product.js";

describe("product constants", () => {
  it("uses a branch prefix that is never a default branch name", () => {
    expect(PRODUCT.branchPrefix.endsWith("/")).toBe(true);
  });
});
