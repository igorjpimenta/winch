import { test } from "node:test";
import assert from "node:assert/strict";
import { SseParser } from "../../../../../../../../plugins/server/tui/winch/src/services/sse.ts";

test("SseParser handles CRLF, comments, ids, event names and chunk splits", () => {
  const parser = new SseParser();
  const frames = [];
  frames.push(...parser.push(": heartbeat\r\n\r\n"));
  frames.push(...parser.push("id: 12\r\nevent: hello\r\ndata: {\"cursor\":"));
  frames.push(...parser.push("12}\r\n\r\n"));
  frames.push(...parser.push("id: 13\nevent: item\ndata: line1\ndata: line2\n\n"));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].type, "comment");
  assert.equal(frames[1].type, "event");
  assert.equal(frames[1].event, "hello");
  assert.equal(frames[1].id, "12");
  assert.equal(frames[1].data, "{\"cursor\":12}");
  assert.equal(frames[2].id, "13");
  assert.equal(frames[2].event, "item");
  assert.equal(frames[2].data, "line1\nline2");
});

test("SseParser flushes trailing frame on end and ignores empty frames", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push("\n\n\n"), []);
  parser.push("data: {\"a\":1}");
  const end = parser.end();
  assert.equal(end.length, 1);
  assert.equal(end[0].data, "{\"a\":1}");
  assert.deepEqual(parser.push(""), []);
});

test("SseParser strips only one leading space after field colon", () => {
  const parser = new SseParser();
  const frames = parser.push("data:  two spaces\ndata:none\n\n");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data, " two spaces\nnone");
});
