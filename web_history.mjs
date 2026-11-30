// Web chat history, grouped into threads — the signed-in account's past
// conversations, saved on the server so they survive a reload or a
// different device. A thread is one conversation: it opens in the Threads
// tab, named from its first queries with a date, and re-opens into chat.
// The current chat window always starts empty — old turns load only when
// a thread is opened. Anonymous chat is never saved: there is no account
// to save it to. Only real chat turns are recorded — a questions turn has
// no reply. History is message text only, never a phrase.
// Retention: newest 100 rows per thread, newest 50 threads per account.

const WEB_THREAD_ROWS = 100;
const WEB_THREAD_LIMIT = 50;

// A thread's name, from its first queries with a date: the first user
// message, and the second too when the first was too short to say much
// ("food", "help"). The date is the day the thread started.
export function makeThreadTitle(firstMessage, secondMessage, when = new Date()) {
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  let base = clean(firstMessage) || 'Photo';
  const second = clean(secondMessage);
  if (base.length < 25 && second) base = `${base} · ${second}`;
  const short = base.length > 60 ? base.slice(0, 60).trimEnd() + '…' : base;
  const date = new Date(when).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${short} — ${date}`;
}

export async function createThread(sql, userId, firstMessage) {
  const rows = await sql`
    INSERT INTO web_chat_threads (user_id, title)
    VALUES (${userId}, ${makeThreadTitle(firstMessage)})
    RETURNING id, title`;
  const thread = rows[0];
  // Keep only the newest 50 threads for this account; older ones (and
  // their turns, via CASCADE) go.
  await sql`
    DELETE FROM web_chat_threads WHERE user_id = ${userId}
      AND id NOT IN (
        SELECT id FROM web_chat_threads WHERE user_id = ${userId}
        ORDER BY updated_at DESC, created_at DESC LIMIT ${WEB_THREAD_LIMIT})`;
  return thread;
}

export async function getThread(sql, userId, threadId) {
  const rows = await sql`
    SELECT id, title, created_at, updated_at FROM web_chat_threads
    WHERE id = ${threadId} AND user_id = ${userId}`;
  return rows[0] ?? null;
}

export async function getThreads(sql, userId) {
  // Only threads that hold at least one turn — a thread started for a
  // questions turn that was never answered does not show.
  const rows = await sql`
    SELECT t.id, t.title, t.created_at, t.updated_at,
      (SELECT COUNT(*) FROM web_chat_history h WHERE h.thread_id = t.id) AS turns
    FROM web_chat_threads t
    WHERE t.user_id = ${userId}
      AND EXISTS (SELECT 1 FROM web_chat_history h WHERE h.thread_id = t.id)
    ORDER BY t.updated_at DESC, t.created_at DESC
    LIMIT ${WEB_THREAD_LIMIT}`;
  return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at, turns: Number(r.turns) }));
}

export async function getThreadTurns(sql, userId, threadId) {
  const rows = await sql`
    SELECT role, content FROM web_chat_history
    WHERE user_id = ${userId} AND thread_id = ${threadId}
    ORDER BY created_at ASC, id ASC
    LIMIT ${WEB_THREAD_ROWS}`;
  return rows.map((r) => ({ role: r.role, content: r.content }));
}

export async function recordWebChatTurn(sql, userId, threadId, userText, assistantText) {
  await sql`
    INSERT INTO web_chat_history (user_id, thread_id, role, content)
    VALUES (${userId}, ${threadId}, 'user', ${userText})`;
  await sql`
    INSERT INTO web_chat_history (user_id, thread_id, role, content)
    VALUES (${userId}, ${threadId}, 'assistant', ${assistantText})`;
  await sql`
    UPDATE web_chat_threads SET updated_at = now()
    WHERE id = ${threadId} AND user_id = ${userId}`;
  // Keep only the newest 100 rows in this thread.
  await sql`
    DELETE FROM web_chat_history WHERE thread_id = ${threadId}
      AND id NOT IN (
        SELECT id FROM web_chat_history WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, id DESC LIMIT ${WEB_THREAD_ROWS})`;
  // Name the thread from its first queries: the title forms from the
  // first user message, and the second completes it when the first was
  // short. After the second user message the title is frozen.
  const userCount = await sql`
    SELECT COUNT(*) AS n FROM web_chat_history
    WHERE thread_id = ${threadId} AND role = 'user'`;
  if (Number(userCount[0].n) <= 2) {
    const first = await sql`
      SELECT content, created_at FROM web_chat_history
      WHERE thread_id = ${threadId} AND role = 'user'
      ORDER BY created_at ASC, id ASC LIMIT 2`;
    if (first.length) {
      const title = makeThreadTitle(first[0].content, first[1]?.content, new Date(first[0].created_at));
      await sql`
        UPDATE web_chat_threads SET title = ${title}
        WHERE id = ${threadId} AND user_id = ${userId}`;
    }
  }
}
