// StreetChat SMS appointment reminders.
//
// Finds appointments whose reminder time has come (remind_via = 'sms',
// remind_at <= now(), not yet sent), sends one short SMS to the user's
// latest SMS session phone number, and marks the appointment sent so it is
// never texted twice. A user with no SMS session is skipped, not failed.
// The message never contains a personal phrase or any secret — only the
// appointment title, time, and address.

export async function sendDueReminders(sql, sendSms) {
  if (typeof sendSms !== 'function') throw new Error('sendDueReminders: sendSms is required.');
  const due = await sql`
    SELECT id, user_id, title, address, appt_at
    FROM appointments
    WHERE remind_via = 'sms'
      AND remind_at <= now()
      AND reminder_sent_at IS NULL
    ORDER BY remind_at ASC`;
  let sent = 0;
  let skipped = 0;

  for (const appt of due) {
    // The user's phone number is the channel_key of their latest SMS session.
    const sess = await sql`
      SELECT channel_key FROM sessions
      WHERE user_id = ${appt.user_id} AND channel = 'sms'
      ORDER BY last_seen_at DESC LIMIT 1`;
    const phone = sess[0]?.channel_key;
    if (!phone) {
      skipped++;
      continue;
    }
    const when = new Date(appt.appt_at).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    const message =
      `StreetChat reminder: ${appt.title} — ${when}` +
      (appt.address ? ` at ${appt.address}.` : '.');
    let delivered = false;
    try {
      const res = await sendSms(phone, message);
      delivered = !res || res.ok !== false;
    } catch {
      delivered = false;
    }
    if (!delivered) {
      skipped++;
      continue;
    }
    // Claim the send atomically: only mark it if nobody else already did.
    const marked = await sql`
      UPDATE appointments SET reminder_sent_at = now()
      WHERE id = ${appt.id} AND reminder_sent_at IS NULL
      RETURNING id`;
    if (marked.length) sent++;
    else skipped++;
  }
  // Goal steps with a reminder due: the step's remindAt has come and
  // it has not been sent yet. One SMS per step, then mark that step sent
  // inside the JSONB (by its 0-based index) so it is never texted twice.
  const dueSteps = await sql`
    SELECT g.id AS goal_id, g.user_id, g.title AS goal_title,
           s.step AS step, s.idx AS idx
    FROM goals g,
         LATERAL jsonb_array_elements(g.steps) WITH ORDINALITY AS s(step, idx)
    WHERE s.step->>'remindAt' IS NOT NULL
      AND s.step->>'remindAt' ~ '^\\d{4}-\\d{2}-\\d{2}'
      AND (s.step->>'remindAt')::timestamptz <= now()
      AND s.step->>'reminderSentAt' IS NULL
    ORDER BY (s.step->>'remindAt')::timestamptz ASC`;

  for (const row of dueSteps) {
    const sess = await sql`
      SELECT channel_key FROM sessions
      WHERE user_id = ${row.user_id} AND channel = 'sms'
      ORDER BY last_seen_at DESC LIMIT 1`;
    const phone = sess[0]?.channel_key;
    if (!phone) {
      skipped++;
      continue;
    }
    const when = new Date(row.step.remindAt).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    const message =
      `StreetChat reminder: ${row.goal_title} — ${row.step.text} — ${when}`;
    let delivered = false;
    try {
      const res = await sendSms(phone, message);
      delivered = !res || res.ok !== false;
    } catch {
      delivered = false;
    }
    if (!delivered) {
      skipped++;
      continue;
    }
    // Claim the send atomically: only mark it if it is still unsent.
    const idx0 = Number(row.idx) - 1;
    const marked = await sql.query(
      `UPDATE goals SET steps = jsonb_set(steps, '{${idx0},reminderSentAt}', to_jsonb($2::text), true) WHERE id = $1 AND steps->${idx0}->>'reminderSentAt' IS NULL RETURNING id`,
      [row.goal_id, new Date().toISOString()],
    );
    if (marked.length) sent++;
    else skipped++;
  }
  return { sent, skipped };
}
