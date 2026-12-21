import { describe, expect, it } from "vitest";
import { pickProject } from "./config.js";

const PROJECTS = [{ id: "p1" }, { id: "p2" }];

describe("pickProject", () => {
  it("uses the saved project when the account has it", () => {
    expect(pickProject(PROJECTS, "p2")).toEqual({ id: "p2" });
  });

  it("falls back to the first project when the saved one is not on this account", () => {
    expect(pickProject(PROJECTS, "other-account")).toEqual({ id: "p1" });
  });

  it("uses the first project when none is saved", () => {
    expect(pickProject(PROJECTS, undefined)).toEqual({ id: "p1" });
  });
});
