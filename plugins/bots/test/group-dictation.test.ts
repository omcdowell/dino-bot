import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hostDictation,
  insertDictation,
  keepDraft,
  keptDrafts,
  showsDictationOverlay,
  transcriptSends,
} from "../client/group-dictation";

test("hostDictation: older apps without the API hide the mic", () => {
  // What the 0.11 runtime module looks like (build 27 and older).
  const old = { Icon() {}, Modal() {}, ScrollView: {}, TextInput: {}, useToast() {} };
  assert.equal(hostDictation(old), null);
  assert.equal(hostDictation(undefined), null);
  assert.equal(hostDictation(null), null);
  assert.equal(hostDictation({ usePluginDictation() {} }), null, "hook without the overlay");
  assert.equal(hostDictation({ DictationOverlay() {} }), null, "overlay without the hook");
});

test("hostDictation: build 28 runtime gives the hook and the overlay", () => {
  const usePluginDictation = () => null;
  const DictationOverlay = () => null;
  const api = hostDictation({ Icon() {}, usePluginDictation, DictationOverlay });
  assert.ok(api);
  assert.equal(api.usePluginDictation, usePluginDictation);
  assert.equal(api.DictationOverlay, DictationOverlay);
  // memo/forwardRef components are objects
  assert.ok(hostDictation({ usePluginDictation, DictationOverlay: { $$typeof: Symbol.for("react.memo") } }));
});

test("showsDictationOverlay: recording, transcribing and failed; not idle", () => {
  assert.equal(showsDictationOverlay("idle", false, false), false);
  assert.equal(showsDictationOverlay("recording", true, false), true);
  assert.equal(showsDictationOverlay("uploading", false, true), true);
  assert.equal(showsDictationOverlay("failed", false, false), true);
});

test("insertDictation: into an empty draft", () => {
  assert.deepEqual(insertDictation("", 0, " check the logs "), { text: "check the logs", cursor: 14 });
});

test("insertDictation: at the end, after a word, adds one space", () => {
  assert.deepEqual(insertDictation("@Otto", 5, "check the logs"), { text: "@Otto check the logs", cursor: 20 });
  assert.deepEqual(insertDictation("@Otto ", 6, "check"), { text: "@Otto check", cursor: 11 });
});

test("insertDictation: mid-text keeps the words apart on both sides", () => {
  assert.deepEqual(insertDictation("@Otto please", 5, "and Ida"), { text: "@Otto and Ida please", cursor: 13 });
  assert.deepEqual(insertDictation("ab", 1, "X"), { text: "a X b", cursor: 3 });
});

test("insertDictation: empty transcript leaves the draft alone; cursor clamped", () => {
  assert.deepEqual(insertDictation("hello", 3, "   "), { text: "hello", cursor: 3 });
  assert.deepEqual(insertDictation("hi", 99, "there"), { text: "hi there", cursor: 8 });
});

test("keptDrafts: a draft (with dictated text in it) outlives a re-evaluated bundle", () => {
  // The app re-evaluates the plugin after a route switch: the new bundle reads the same global.
  const runtime = {};
  keepDraft("g1", "dictated words", runtime);
  keepDraft("g2", "other group", runtime);
  assert.equal(keptDrafts(runtime).get("g1"), "dictated words");
  assert.equal(keptDrafts(runtime).get("g2"), "other group");
  keepDraft("g1", "", runtime); // sent: the draft is cleared
  assert.equal(keptDrafts(runtime).has("g1"), false);
});

test("transcriptSends (DR2): each clip keeps its own insert-and-send, whatever a later confirm says", () => {
  // Clip 1 stopped with insert and send, clip 2 with insert before clip 1's text landed. The old
  // single flag was cleared by the second confirm, so clip 1 was inserted, not sent.
  const pending = { current: false };
  pending.current = true; // confirm 1: insert and send
  pending.current = false; // confirm 2: insert
  assert.equal(transcriptSends({ send: true }, pending), true, "clip 1 is sent");
  assert.equal(transcriptSends({ send: false }, pending), false, "clip 2 is inserted");
});

test("transcriptSends: apps without meta keep the composer-wide flag, taken once", () => {
  const pending = { current: true };
  assert.equal(transcriptSends(undefined, pending), true);
  assert.equal(pending.current, false);
  assert.equal(transcriptSends(undefined, pending), false);
});
