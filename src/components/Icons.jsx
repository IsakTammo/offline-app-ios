/**
 * Line icons used across the app, as react-native-svg components.
 *
 * API (pinned by usage in ChatScreen):
 *   BackIcon PhoneIcon VideoIcon TimerIcon EmojiIcon ImageIcon SendIcon
 *   MicIcon SearchIcon
 * Each accepts { size=24, color='currentColor', strokeWidth=2 }.
 *
 * NOTE: reconstructed. Glyphs are clean generic line icons; swap paths to
 * match the original art if/when recovered.
 */

import React from 'react';
import Svg, { Path, Circle, Line, Polyline, Polygon, Rect, G } from 'react-native-svg';

function Base({ size = 24, color = '#E7F0EA', strokeWidth = 2, children }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </Svg>
  );
}

export const BackIcon = (p) => (
  <Base {...p}><Line x1="19" y1="12" x2="5" y2="12" /><Polyline points="12 19 5 12 12 5" /></Base>
);

export const PhoneIcon = (p) => (
  <Base {...p}><Path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" /></Base>
);

export const VideoIcon = (p) => (
  <Base {...p}><Polyline points="23 7 16 12 23 17 23 7" /><Rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></Base>
);

// ── Call-screen icons (paths match the web app's call controls) ──────────────
export const SpeakerIcon = (p) => (
  <Base {...p}><Polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><Path d="M19.07 4.93a10 10 0 0 1 0 14.14" /><Path d="M15.54 8.46a5 5 0 0 1 0 7.07" /></Base>
);

export const SpeakerOffIcon = (p) => (
  <Base {...p}><Polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><Line x1="23" y1="9" x2="17" y2="15" /><Line x1="17" y1="9" x2="23" y2="15" /></Base>
);

export const MicOffIcon = (p) => (
  <Base {...p}><Line x1="1" y1="1" x2="23" y2="23" /><Path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" /><Path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" /><Line x1="12" y1="19" x2="12" y2="23" /></Base>
);

export const MusicIcon = (p) => (
  <Base {...p}><Path d="M9 18V5l12-2v13" /><Circle cx="6" cy="18" r="3" /><Circle cx="18" cy="16" r="3" /></Base>
);

export const FlipCameraIcon = (p) => (
  <Base {...p}><Polyline points="23 4 23 10 17 10" /><Polyline points="1 20 1 14 7 14" /><Path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" /></Base>
);

export const ShieldIcon = (p) => (
  <Base {...p}><Path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></Base>
);

// Hang-up: the phone glyph rotated 135°, exactly like the web app's End button.
export const PhoneOffIcon = (p) => (
  <Base {...p}><G origin="12, 12" rotation={135} scale={0.78}><Path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" /></G></Base>
);

export const TimerIcon = (p) => (
  <Base {...p}><Circle cx="12" cy="13" r="8" /><Line x1="12" y1="13" x2="12" y2="9" /><Line x1="9" y1="2" x2="15" y2="2" /></Base>
);

export const EmojiIcon = (p) => (
  <Base {...p}><Circle cx="12" cy="12" r="10" /><Path d="M8 14s1.5 2 4 2 4-2 4-2" /><Line x1="9" y1="9" x2="9.01" y2="9" /><Line x1="15" y1="9" x2="15.01" y2="9" /></Base>
);

export const ImageIcon = (p) => (
  <Base {...p}><Rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><Circle cx="8.5" cy="8.5" r="1.5" /><Polyline points="21 15 16 10 5 21" /></Base>
);

export const SendIcon = (p) => (
  <Base {...p}><Line x1="22" y1="2" x2="11" y2="13" /><Polyline points="22 2 15 22 11 13 2 9 22 2" /></Base>
);

export const MicIcon = (p) => (
  <Base {...p}><Path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" /><Path d="M19 10v2a7 7 0 0 1-14 0v-2" /><Line x1="12" y1="19" x2="12" y2="23" /></Base>
);

export const SearchIcon = (p) => (
  <Base {...p}><Circle cx="11" cy="11" r="8" /><Line x1="21" y1="21" x2="16.65" y2="16.65" /></Base>
);

// Settings gear — exact path from the web app header.
export const SettingsIcon = (p) => (
  <Base {...p}>
    <Circle cx="12" cy="12" r="3" />
    <Path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 012.83 0l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />
  </Base>
);

// Chat bubble — bottom-nav "chats" glyph.
export const ChatIcon = (p) => (
  <Base {...p}><Path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></Base>
);

// File/notes — bottom-nav "notes" glyph.
export const NotesIcon = (p) => (
  <Base {...p}>
    <Path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <Polyline points="14 2 14 8 20 8" />
    <Line x1="9" y1="13" x2="15" y2="13" />
    <Line x1="9" y1="17" x2="13" y2="17" />
  </Base>
);

// Copy.
export const CopyIcon = (p) => (
  <Base {...p}>
    <Rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <Path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Base>
);

// QR (three finder squares) — used for "show my QR".
export const QrIcon = (p) => (
  <Base {...p}>
    <Rect x="3" y="3" width="7" height="7" />
    <Rect x="14" y="3" width="7" height="7" />
    <Rect x="3" y="14" width="7" height="7" />
  </Base>
);

// QR scan (finder squares + scanner marks) — used for "scan a QR".
export const QrScanIcon = (p) => (
  <Base {...p}>
    <Rect x="3" y="3" width="7" height="7" />
    <Rect x="14" y="3" width="7" height="7" />
    <Rect x="3" y="14" width="7" height="7" />
    <Line x1="14" y1="14" x2="14" y2="21" />
    <Line x1="18" y1="14" x2="18" y2="18" />
    <Line x1="14" y1="18" x2="18" y2="18" />
    <Line x1="21" y1="14" x2="21" y2="21" />
  </Base>
);

// Padlock — time-locked messages.
export const LockIcon = (p) => (
  <Base {...p}>
    <Rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <Path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </Base>
);

// Share (nodes) — exact path from the web app.
export const ShareIcon = (p) => (
  <Base {...p}>
    <Circle cx="18" cy="5" r="3" />
    <Circle cx="6" cy="12" r="3" />
    <Circle cx="18" cy="19" r="3" />
    <Line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
    <Line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
  </Base>
);

// ── Chat-list swipe / contact-menu icons ────────────────────────────────────
export const PinIcon = (p) => (
  <Base {...p}><Line x1="12" y1="17" x2="12" y2="22" /><Path d="M5 17h14l-1.8-2.4a2 2 0 0 1-.4-1.2V7a1 1 0 0 1 1-1V4H7v2a1 1 0 0 1 1 1v6.4a2 2 0 0 1-.4 1.2L5 17z" /></Base>
);

export const BellOffIcon = (p) => (
  <Base {...p}><Path d="M13.73 21a2 2 0 0 1-3.46 0" /><Path d="M18.63 13A17.89 17.89 0 0 1 18 8" /><Path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14" /><Path d="M18 8a6 6 0 0 0-9.33-5" /><Line x1="1" y1="1" x2="23" y2="23" /></Base>
);

export const UnreadIcon = (p) => (
  <Base {...p}><Path d="M4 4h16v12H5.17L4 17.17V4z" /><Circle cx="18" cy="6" r="3" fill={p.color || '#E7F0EA'} stroke="none" /></Base>
);

export const CheckIcon = (p) => (
  <Base {...p}><Polyline points="20 6 9 17 4 12" /></Base>
);

export const EditIcon = (p) => (
  <Base {...p}><Path d="M12 20h9" /><Path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" /></Base>
);

// Arrow into a tray: save a copy to the phone.
export const SaveIcon = (p) => (
  <Base {...p}><Path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><Polyline points="7 10 12 15 17 10" /><Line x1="12" y1="15" x2="12" y2="3" /></Base>
);

export const TrashIcon = (p) => (
  <Base {...p}><Polyline points="3 6 5 6 21 6" /><Path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></Base>
);

export const BlockIcon = (p) => (
  <Base {...p}><Circle cx="12" cy="12" r="10" /><Line x1="4.93" y1="4.93" x2="19.07" y2="19.07" /></Base>
);

export const ReportIcon = (p) => (
  <Base {...p}><Path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" /><Line x1="4" y1="22" x2="4" y2="15" /></Base>
);

export default {
  BackIcon, PhoneIcon, VideoIcon, TimerIcon, EmojiIcon, ImageIcon, SendIcon, MicIcon, SearchIcon,
  SettingsIcon, ChatIcon, NotesIcon, CopyIcon, QrIcon, QrScanIcon, ShareIcon, LockIcon,
  PinIcon, BellOffIcon, UnreadIcon, CheckIcon, EditIcon, SaveIcon, TrashIcon, BlockIcon, ReportIcon, FlipCameraIcon,
};
