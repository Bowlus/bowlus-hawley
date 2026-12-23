// Asana comments shown on worker task cards. Asana owns the comments; Hawley only reads them and keeps a
// short in-memory copy, so a worker page never waits long for Asana.

// Typing this tag in an Asana comment sends the comment to the tech. Everything untagged stays in Asana.
const WORKER_TAG = /(^|[^\w.])@techs?\b[:,]?[ \t]*/gi;
const MAX_COMMENTS = 5;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

// Asana's plain text turns an @mention into a profile URL; the HTML version keeps the person's name.
function plainText(story) {
  if (!story.html_text) return String(story.text || "").trim();
  return String(story.html_text)
    .replace(/<li>/gi, "\n- ")
    .replace(/<br\s*\/?>|<\/(p|h1|h2|ul|ol|blockquote)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (match, decimal, hex, name) => {
      const code = decimal ? Number(decimal) : hex ? parseInt(hex, 16) : null;
      if (code !== null) return code <= 0x10ffff ? String.fromCodePoint(code) : match;
      return ENTITIES[name.toLowerCase()] ?? match;
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Tagged comments only, newest first, without the tag itself.
export function commentsFromStories(stories) {
  return (stories || [])
    .filter(story => story.resource_subtype === "comment_added")
    .map(story => ({ story, text: plainText(story) }))
    .filter(({ text }) => text.search(WORKER_TAG) !== -1)
    .map(({ story, text }) => ({
      id: String(story.gid || ""),
      author: story.created_by?.name || "Asana",
      text: text.replace(WORKER_TAG, "$1").trim(),
      createdAt: story.created_at || ""
    }))
    .filter(comment => comment.text)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_COMMENTS);
}

export function createTaskCommentCache({ fetchStories, ttlMs = 120000, keepMs = 86400000, concurrency = 4, now = Date.now, onError = () => {} }) {
  const entries = new Map();
  const queue = [];
  let active = 0;

  function next() {
    while (active < concurrency && queue.length) {
      const run = queue.shift();
      active += 1;
      run().finally(() => {
        active -= 1;
        next();
      });
    }
  }

  function refresh(taskGid) {
    const entry = entries.get(taskGid) || { comments: null, checkedAt: -Infinity, failed: false, pending: null };
    entries.set(taskGid, entry);
    if (entry.pending) return entry.pending;
    if (now() - entry.checkedAt < ttlMs) return null;
    entry.pending = new Promise(resolve => {
      queue.push(async () => {
        try {
          entry.comments = commentsFromStories(await fetchStories(taskGid));
          entry.failed = false;
        } catch (error) {
          // Keep showing the last good copy; the next check retries.
          entry.failed = true;
          onError(error, taskGid);
        }
        entry.checkedAt = now();
        entry.pending = null;
        resolve();
      });
    });
    next();
    return entry.pending;
  }

  return {
    // Checks stale tasks, waiting at most waitMs. Slower answers land in the cache for the next page poll.
    async refresh(taskGids, waitMs) {
      for (const [gid, entry] of entries) {
        if (!entry.pending && now() - entry.checkedAt > keepMs) entries.delete(gid);
      }
      const pending = [...new Set(taskGids)].map(refresh).filter(Boolean);
      if (!pending.length) return;
      let timer;
      await Promise.race([
        Promise.all(pending),
        new Promise(resolve => { timer = setTimeout(resolve, waitMs); })
      ]);
      clearTimeout(timer);
    },
    read(taskGid) {
      const entry = entries.get(taskGid);
      return { comments: entry?.comments || [], unavailable: Boolean(entry?.failed && !entry.comments) };
    }
  };
}
