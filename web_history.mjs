// Web chat history — the signed-in account's past chat turns, saved on the
// server so the conversation survives a reload or a different device.
// Same shape as sms_history, keyed by user_id only: web chat always has an
// account (anonymous chat is never saved — there is no account to save it
// to). Only real chat turns are recorded — a questions turn has no reply.
// History is message text only, never a phrase. Kept to the newest 20
// rows — the same window the page keeps in memory (chatHistory, last 20).

const WEB_HISTORY_ROWS = 20;

export async function getWebChatHistory(sql, userId) {
  const rows = await sql`
    SELECT role, content FROM web_chat_history
    WHERE user_id = ${userId}
    ORDER BY created_at DESC, id DESC
    LIMIT ${WEB_HISTORY_ROWS}`;
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

export async function recordWebChatTurn(sql, userId, userText, assistantText) {
  await sql`
    INSERT INTO web_chat_history (user_id, role, content)
    VALUES (${userId}, 'user', ${userText})`;
  await sql`
    INSERT INTO web_chat_history (user_id, role, content)
    VALUES (${userId}, 'assistant', ${assistantText})`;
  // Keep only the newest 20 rows for this account.
  await sql`
    DELETE FROM web_chat_history WHERE user_id = ${userId}
      AND id NOT IN (
        SELECT id FROM web_chat_history WHERE user_id = ${userId}
        ORDER BY created_at DESC, id DESC LIMIT ${WEB_HISTORY_ROWS})`;
}
