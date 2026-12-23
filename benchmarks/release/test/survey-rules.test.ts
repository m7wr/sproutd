import { expect, test } from "bun:test";
import { SPROUTD_NOT_FOUND, surveyAnswered, surveyHeaders } from "../survey-rules.ts";

test("only sproutd's own app-not-found 404 fails a survey app", () => {
  expect(surveyAnswered("sproutd", { status: 404, body: SPROUTD_NOT_FOUND })).toBe(false);
  expect(surveyAnswered("sproutd", { status: 0, body: "TypeError: fetch failed" })).toBe(false);
});

test("an app that answers 404 by its own rule counts as up", () => {
  expect(surveyAnswered("sproutd", { status: 404, body: "Not found" })).toBe(true);
  expect(surveyAnswered("sproutd", { status: 404, body: "" })).toBe(true);
  expect(surveyAnswered("sproutd", { status: 404, body: `${SPROUTD_NOT_FOUND} in the app's own words` })).toBe(true);
});

test("any other status counts as up, 403 and 5xx included", () => {
  for (const status of [200, 201, 301, 403, 405, 500, 503]) expect(surveyAnswered("sproutd", { status, body: "x" })).toBe(true);
});

test("the sproutd body is only a failure on sproutd", () => {
  expect(surveyAnswered("workerd", { status: 404, body: SPROUTD_NOT_FOUND })).toBe(true);
  expect(surveyAnswered("workerd", { status: 0, body: "refused" })).toBe(false);
});

test("the harness Host wins over an app request's own Host header, whatever its case", () => {
  const own = { Host: "example.com", accept: "text/html", "X-Test": "1" };
  expect(surveyHeaders(own, "tpl-a.localhost")).toEqual({ accept: "text/html", "X-Test": "1", host: "tpl-a.localhost" });
  expect(own.Host).toBe("example.com");
});

test("an engine with no Host routing keeps the app's own request headers", () => {
  expect(surveyHeaders({ host: "example.com", accept: "*/*" }, undefined)).toEqual({ host: "example.com", accept: "*/*" });
  expect(surveyHeaders(undefined, "a.localhost")).toEqual({ host: "a.localhost" });
  expect(surveyHeaders(undefined, undefined)).toEqual({});
});
