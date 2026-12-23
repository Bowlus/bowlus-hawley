import test from "node:test";
import assert from "node:assert/strict";

import { commentsFromStories, createTaskCommentCache } from "../task-comments.js";

const story = (gid, text, extra = {}) => ({
  gid, text, resource_subtype: "comment_added", created_at: `2026-12-22T10:0${gid}:00.000Z`, created_by: { name: "Erick" }, ...extra
});

test("workers see only comments tagged @tech, newest first, without the tag", () => {
  const comments = commentsFromStories([
    story(1, "@tech Use the 2024 trim"),
    story(2, "Private note about scheduling"),
    story(3, "Hawley worker pilot timer logged 1h 5m."),
    story(4, "Email ops@tech.example or ask @technician"),
    story(5, "@tech marked this complete", { resource_subtype: "marked_complete" }),
    story(6, "Make 4 sets, not 3 @Techs"),
    story(7, "@tech")
  ]);
  assert.deepEqual(comments.map(comment => comment.text), ["Make 4 sets, not 3", "Use the 2024 trim"]);
  assert.equal(comments[0].author, "Erick");
});

test("mentions keep the person's name and markup becomes plain text", () => {
  const [comment] = commentsFromStories([story(1, "https://app.asana.com/0/123 check", {
    html_text: "<body>@tech: <a data-asana-gid=\"1\">@Andrew Montiel</a> trim &lt; 1/2&quot; &amp; deburr<ul><li>Port</li><li>Starboard</li></ul></body>"
  })]);
  assert.equal(comment.text, "@Andrew Montiel trim < 1/2\" & deburr\n- Port\n- Starboard");
});

test("the cache shares reads, keeps the last good copy, and reports tasks it never could read", async () => {
  let time = 0;
  let calls = 0;
  let fail = false;
  const cache = createTaskCommentCache({
    now: () => time,
    fetchStories: async () => {
      calls += 1;
      if (fail) throw new Error("Asana is down");
      return [story(1, "@tech Make 3")];
    }
  });
  await Promise.all([cache.refresh(["a", "a"], 1000), cache.refresh(["a"], 1000)]);
  await cache.refresh(["a"], 1000);
  assert.equal(calls, 1);

  time += 120000;
  fail = true;
  await cache.refresh(["a", "b"], 1000);
  assert.equal(cache.read("a").comments[0].text, "Make 3");
  assert.equal(cache.read("a").unavailable, false);
  assert.deepEqual(cache.read("b"), { comments: [], unavailable: true });
});

test("a slow Asana answer does not hold up the page and shows on the next read", async () => {
  let answer;
  const cache = createTaskCommentCache({ fetchStories: () => new Promise(resolve => { answer = resolve; }) });
  await cache.refresh(["a"], 5);
  assert.deepEqual(cache.read("a"), { comments: [], unavailable: false });
  answer([story(1, "@tech Late but here")]);
  await cache.refresh(["a"], 1000);
  assert.equal(cache.read("a").comments[0].text, "Late but here");
});
