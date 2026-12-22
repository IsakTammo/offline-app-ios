/**
 * Static UI constants.
 *
 * API (pinned by usage in ChatScreen): EMOJIS, QUICK_REACTIONS
 *
 * NOTE: reconstructed. Lists are reasonable defaults; adjust freely — nothing
 * depends on exact contents.
 */

// Emoji picker grid (compact set).
export const EMOJIS = [
  '😀', '😁', '😂', '🤣', '😊', '😍', '😘', '😎', '🤩', '🥳',
  '🙂', '😉', '😌', '😏', '😴', '😇', '🤔', '🫡', '🥲', '😬',
  '😅', '😆', '😋', '😜', '🤪', '😝', '🤨', '🧐', '😐', '😶',
  '🙄', '😮', '😯', '😲', '😳', '🥺', '😢', '😭', '😤', '😠',
  '😡', '🤬', '🤯', '😱', '😨', '😰', '😥', '😓', '🫠', '🤗',
  '👍', '👎', '👏', '🙌', '🙏', '👌', '🤌', '✌️', '🤞', '🫶',
  '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🔥', '✨',
  '🎉', '💯', '👀', '💀', '🤝', '💪', '🧠', '🫢', '🤫', '🤐',
];

// Long-press quick reactions bar.
export const QUICK_REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🔥'];

export const MAX_GROUP_MEMBERS = 50;

export default { EMOJIS, QUICK_REACTIONS, MAX_GROUP_MEMBERS };
