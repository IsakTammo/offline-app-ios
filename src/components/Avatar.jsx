/**
 * Avatar — matches the web app's .contact-avatar / .chat-avatar:
 * dark bg-4 disc, accent-green text, thin line-strong border.
 *
 * Text:
 *   • contacts → first two characters of the id (e.g. "90"); once renamed,
 *                the first letter/digit of the new name (e.g. "C")
 *   • groups   → first letter of the group name (e.g. "G")
 *
 * Props: { name, id, size=40, isGroup=false }
 */

import React from 'react';
import { View, Text } from 'react-native';
import { useTheme } from '../theme';
import { shortId } from '../utils/helpers';

// A name the user typed (e.g. "Carlos"), as opposed to the id-derived
// placeholder (the short id or the id itself).
function isCustomName(name, id) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (!id) return true;
  const sid = String(id);
  return n !== sid && n !== shortId(sid) && !sid.startsWith(n.replace(/….*$/, ''));
}

function label(name, id, isGroup) {
  const src = String(name || id || '?').trim();
  if (isGroup) {
    const ch = src.replace(/^[^0-9A-Za-zÀ-ÿ]+/, '')[0] || src[0] || '#';
    return ch.toUpperCase();
  }
  // Renamed contact → first letter/digit of the new name ("Carlos" → "C").
  if (isCustomName(name, id)) {
    const ch = src.replace(/^[^0-9A-Za-zÀ-ÿ]+/, '')[0] || src[0] || '?';
    return ch.toUpperCase();
  }
  const base = String(id || name || '?').trim();
  const clean = base.replace(/[^0-9A-Za-zÀ-ÿ]/g, '');
  return (clean.slice(0, 2) || base.slice(0, 2) || '?').toUpperCase();
}

export default function Avatar({ name, id, size = 40, isGroup = false }) {
  const { colors, typography } = useTheme();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: isGroup ? size * 0.28 : size / 2,
        backgroundColor: colors.bg4 || colors.bg3,
        borderWidth: 1,
        borderColor: colors.lineStrong,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text
        style={{
          color: colors.accent,
          fontFamily: typography.bold,
          fontSize: Math.max(10, Math.round(size * 0.34)),
          letterSpacing: 0.5,
        }}
      >
        {label(name, id, isGroup)}
      </Text>
    </View>
  );
}
