import assert from "node:assert/strict";
import test from "node:test";
import { formatDate, parseSafeDate } from "./format.ts";
import { t } from "./i18n.ts";

test("parseSafeDate rejects invalid inputs and Invalid Date", () => {
  assert.equal(parseSafeDate(null), null);
  assert.equal(parseSafeDate(undefined), null);
  assert.equal(parseSafeDate(""), null);
  assert.equal(parseSafeDate("   "), null);
  assert.equal(parseSafeDate("not-a-valid-date"), null);
  assert.equal(parseSafeDate(Number.NaN), null);
  assert.equal(parseSafeDate(Number.POSITIVE_INFINITY), null);
  assert.equal(parseSafeDate(new Date("invalid")), null);
  assert.equal(parseSafeDate({}), null);
  assert.equal(parseSafeDate(true), null);

  const iso = parseSafeDate("2026-09-20T10:00:00.000Z");
  assert.ok(iso instanceof Date);
  assert.equal(iso?.toISOString(), "2026-09-20T10:00:00.000Z");

  const fromMs = parseSafeDate(1_700_000_000_000);
  assert.ok(fromMs instanceof Date);
  assert.equal(fromMs?.getTime(), 1_700_000_000_000);

  const existing = new Date(1_700_000_000_000);
  assert.equal(parseSafeDate(existing), existing);
});

test("formatDate falls back to unknown time for invalid dates", () => {
  const unknown = t().common.unknownTime;
  assert.equal(formatDate(null), unknown);
  assert.equal(formatDate(undefined), unknown);
  assert.equal(formatDate(new Date("invalid")), unknown);
  assert.notEqual(formatDate(new Date("2026-09-20T10:00:00.000Z")), unknown);
});
