const pool = require('../../config/database');
const conversationRepository = require('../conversation/conversation.repository');
const withTransaction = require('../../utils/withTransaction');
const { WEB_TRIAL_DAYS } = require('../../config/webTrial');

const baseSelect = `
  SELECT
    m.*,
    rm.content AS reply_to_content,
    rm.sender_id AS reply_to_sender_id
  FROM messages m
  LEFT JOIN messages rm ON rm.id = m.reply_to_message_id
`;

const execute = (queryable, query, values) => queryable.query(query, values);

const createMessage = async (msg, queryable = pool) => {
  const query = `
    INSERT INTO messages (id, conversation_id, sender_id, content, media_url, media_type, reply_to_message_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING id;
  `;
  const values = [
    msg.id,
    msg.conversation_id,
    msg.sender_id,
    msg.content,
    msg.media_url ?? null,
    msg.media_type ?? null,
    msg.reply_to_message_id ?? null,
  ];
  await execute(queryable, query, values);
  return findById(msg.id, queryable);
};

const findByConversation = async (
  conversationId,
  viewerId,
  limit = 50,
  offset = 0
) => {
  const result = await pool.query(
    `${baseSelect}
     LEFT JOIN hidden_messages hm
       ON hm.message_id = m.id
      AND hm.user_id = $2
     WHERE m.conversation_id = $1
       AND m.is_deleted = FALSE
       AND hm.message_id IS NULL
     ORDER BY created_at DESC
     LIMIT $3 OFFSET $4`,
    [conversationId, viewerId, limit, offset]
  );
  return result.rows;
};

const findById = async (messageId, queryable = pool) => {
  const result = await execute(
    queryable,
    `${baseSelect} WHERE m.id = $1`,
    [messageId]
  );
  return result.rows[0];
};

/**
 * A conversation's first message opens a 7-day web window for it. Keep
 * users.web_expires_at at the end of the visitor's LAST window, so the purge
 * job (web_expires_at + 30 days) never erases a web identity that still has
 * a conversation open. App identities are untouched (origin filter).
 */
const extendWebWindow = async (conversation, queryable = pool) => {
  if (!conversation.anonymous_id || !conversation.started_at) return;
  await execute(
    queryable,
    `UPDATE users
        SET web_expires_at = GREATEST(
              COALESCE(web_expires_at, $2::timestamp),
              $2::timestamp + ($3 * INTERVAL '1 day'))
      WHERE id = $1 AND origin = 'web'`,
    [conversation.anonymous_id, conversation.started_at, WEB_TRIAL_DAYS],
  );
};

const createMessageWithConversationState = async (msg) => {
  return withTransaction(async (client) => {
    const message = await createMessage(msg, client);
    // A conversation someone deleted on their side comes back when a new
    // message arrives (archived ones stay archived). Blocking is the way to
    // stop receiving messages for good.
    await execute(
      client,
      `UPDATE conversation_user_status
          SET status = 'active', updated_at = NOW()
        WHERE conversation_id = $1 AND status = 'deleted'`,
      [msg.conversation_id],
    );
    const activatedConversation = await conversationRepository.setStartedAt(msg.conversation_id, client);
    if (activatedConversation) {
      await extendWebWindow(activatedConversation, client);
    }
    return {
      message,
      activatedConversation: activatedConversation || null,
    };
  });
};

const softDelete = async (messageId, queryable = pool) => {
  await execute(
    queryable,
    'UPDATE messages SET is_deleted = TRUE WHERE id = $1',
    [messageId]
  );
  return findById(messageId, queryable);
};

const hasPendingReport = async (messageId, queryable = pool) => {
  const result = await execute(
    queryable,
    "SELECT 1 FROM reports WHERE message_id = $1 AND status = 'pending' LIMIT 1",
    [messageId],
  );
  return result.rowCount > 0;
};

const clearMedia = async (messageId, queryable = pool) => {
  await execute(queryable, 'UPDATE messages SET media_url = NULL WHERE id = $1', [messageId]);
};

/** Mark all messages in a conversation as read for a specific recipient. */
const markRead = async (conversationId, recipientId) => {
  await pool.query(
    `UPDATE messages
     SET is_read = TRUE, read_at = NOW()
     WHERE conversation_id = $1
       AND sender_id != $2
       AND is_read = FALSE`,
    [conversationId, recipientId]
  );
};

const hideMessageForUser = async (messageId, userId) => {
  await pool.query(
    `INSERT INTO hidden_messages (user_id, message_id)
     VALUES ($1, $2)
     ON CONFLICT (user_id, message_id) DO NOTHING`,
    [userId, messageId]
  );
};

const unhideMessageForUser = async (messageId, userId) => {
  await pool.query(
    `DELETE FROM hidden_messages
     WHERE user_id = $1 AND message_id = $2`,
    [userId, messageId]
  );
};

const searchByConversation = async (
  conversationId,
  viewerId,
  searchTerm,
  limit = 30,
  offset = 0
) => {
  const result = await pool.query(
    `${baseSelect}
     LEFT JOIN hidden_messages hm
       ON hm.message_id = m.id
      AND hm.user_id = $2
     WHERE m.conversation_id = $1
       AND m.is_deleted = FALSE
       AND hm.message_id IS NULL
       AND m.content ILIKE $3
     ORDER BY m.created_at DESC
     LIMIT $4 OFFSET $5`,
    [conversationId, viewerId, `%${searchTerm}%`, limit, offset]
  );
  return result.rows;
};

const findMediaByConversation = async (
  conversationId,
  viewerId,
  mediaType,
  limit = 50,
  offset = 0
) => {
  const result = await pool.query(
    `${baseSelect}
     LEFT JOIN hidden_messages hm
       ON hm.message_id = m.id
      AND hm.user_id = $2
     WHERE m.conversation_id = $1
       AND m.is_deleted = FALSE
       AND hm.message_id IS NULL
       AND (
         ($3::text IS NULL AND m.media_type IS NOT NULL)
         OR m.media_type = $3
       )
     ORDER BY m.created_at DESC
     LIMIT $4 OFFSET $5`,
    [conversationId, viewerId, mediaType || null, limit, offset]
  );
  return result.rows;
};

module.exports = {
  createMessage,
  createMessageWithConversationState,
  findByConversation,
  findById,
  softDelete,
  hasPendingReport,
  clearMedia,
  markRead,
  hideMessageForUser,
  unhideMessageForUser,
  searchByConversation,
  findMediaByConversation,
};
