/**
 * Web (PWA) identity rules — the PWA is a way in, the app is where
 * conversations continue for good:
 *   - a web visitor can write in a conversation for WEB_TRIAL_DAYS after its
 *     first message; each conversation has its own window, so opening a new
 *     link always works;
 *   - after that the conversation is blocked on the web ("install the app");
 *   - a web identity is purged WEB_LOCK_DAYS after the end of its last
 *     window (users.web_expires_at always holds that end, see
 *     extendWebWindow in message.repository).
 * App identities never expire.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

const WEB_TRIAL_DAYS = 7;
const WEB_LOCK_DAYS = 30;

const ORIGINS = Object.freeze({ WEB: 'web', APP: 'app' });

const computeWebExpiresAt = (createdAt = new Date()) =>
  new Date(new Date(createdAt).getTime() + WEB_TRIAL_DAYS * DAY_MS);

const computeWebPurgeAt = (webExpiresAt) =>
  webExpiresAt ? new Date(new Date(webExpiresAt).getTime() + WEB_LOCK_DAYS * DAY_MS) : null;

/** True when every write window of a web identity is over. App identities: never. */
const isWebLocked = (user, now = new Date()) => {
  if (!user || user.origin !== ORIGINS.WEB || !user.web_expires_at) return false;
  return now.getTime() >= new Date(user.web_expires_at).getTime();
};

/** End of the web write window of a conversation (null before its first message). */
const conversationWebExpiresAt = (conversation) =>
  conversation?.started_at ? computeWebExpiresAt(conversation.started_at) : null;

/**
 * True when `user` may no longer write in `conversation` from the web.
 * App identities: never. A conversation not started yet: never (first message).
 */
const isConversationWebLocked = (conversation, user, now = new Date()) => {
  if (!user || user.origin !== ORIGINS.WEB) return false;
  const expiresAt = conversationWebExpiresAt(conversation);
  return expiresAt !== null && now.getTime() >= expiresAt.getTime();
};

module.exports = {
  WEB_TRIAL_DAYS,
  WEB_LOCK_DAYS,
  ORIGINS,
  computeWebExpiresAt,
  computeWebPurgeAt,
  isWebLocked,
  conversationWebExpiresAt,
  isConversationWebLocked,
};
