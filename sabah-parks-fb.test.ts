import assert from "node:assert";
import test from "node:test";
import {
  findBookingAnnouncements,
  matchBookingAnnouncement,
} from "./sabah-parks-fb.ts";

test("Matches English announcement for 2027 Panalaban Hostel booking", () => {
  const post =
    "PUBLIC NOTICE: Online booking for Mount Kinabalu climb & Panalaban Hostel for the year 2027 is now open! Visit reservation.sabahparks.org.my.";
  const result = matchBookingAnnouncement(post, 2027);
  assert.ok(result !== null);
  assert.ok(result.matchedKeywords.includes("2027"));
  assert.ok(result.matchedKeywords.includes("panalaban"));
  assert.ok(result.matchedKeywords.includes("booking"));
});

test("Matches Malay announcement for 2027 Kinabalu reservations", () => {
  const post =
    "MAKLUMAN: Tempahan pendakian Gunung Kinabalu dan penginapan Panalaban bagi tahun 2027 akan dibuka pada 1 Disember.";
  const result = matchBookingAnnouncement(post, 2027);
  assert.ok(result !== null);
  assert.ok(result.matchedKeywords.includes("tempahan"));
  assert.ok(result.matchedKeywords.includes("dibuka"));
});

test("Ignores posts for the wrong year or unrelated park notices", () => {
  const posts = [
    "Temporary trail closure at Mount Kinabalu due to heavy rain in November 2026.",
    "Tunku Abdul Rahman Marine Park coral reef conservation update 2027.",
    "Panalaban Hostel maintenance notice for December 2026.",
  ];
  const matches = findBookingAnnouncements(posts, 2027);
  assert.strictEqual(matches.length, 0);
});
