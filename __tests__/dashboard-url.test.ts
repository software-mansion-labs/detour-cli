import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { experimentsApiUrl } from "../src/dashboardApi";

describe("the dashboard", () => {
  it("is the production dashboard", () => {
    assert.equal(experimentsApiUrl(), "https://godetour.dev/api/experiments");
  });
});
