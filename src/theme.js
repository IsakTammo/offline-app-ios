/**
 * Offline theme / design system.
 *
 * Exposes ThemeProvider + useTheme(). useTheme() returns
 *   { colors, typography, spacing, radius, dark, setDark }.
 *
 * The token set is derived from exact usage across the recovered screens
 * (colors.bg/bg2/bg3/fg/fgDim/fgFaded/accent/accentSubtle/line/lineStrong/
 * danger/info; typography.mono/size/weight/lineHeight/display; spacing
 * xs/sm/md/base/lg/xl/xxl; radius). Values reflect the app's dark,
 * monospace, "terminal/secure" aesthetic.
 *
 * NOTE: token NAMES are pinned by usage; VALUES are reconstructed. Tune to
 * taste — nothing else depends on the exact hex/px.
 */

import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { ls } from './services/storage';

// The app bundles JetBrains Mono (see App.jsx NavigationContainer fonts and
// ios/ font assets). Keep these names in sync with the bundled font files.
const MONO = 'JetBrainsMono-Regular';
const MONO_BOLD = 'JetBrainsMono-Bold';

// Exact palette taken from the recovered web app (web/app.html :root vars) —
// the web app and the RN app share one design system, so these are the real
// values, not reconstructions.
const darkColors = {
  bg: '#050705',
  bg2: '#0a0d0a',
  bg3: '#0f1310',
  bg4: '#151a15',
  fg: '#d4e4d4',
  fgDim: '#7a8a7c',
  fgFaded: '#3a433a',
  accent: '#2ecc4d',
  accentBright: '#3fee60',
  accentDim: '#1e8a33',
  accentGlow: 'rgba(46, 204, 77, 0.25)',
  accentSubtle: 'rgba(46, 204, 77, 0.08)',
  line: 'rgba(46, 204, 77, 0.08)',
  lineStrong: 'rgba(46, 204, 77, 0.18)',
  warning: '#ffb84d',
  danger: '#ff5c5c',
  info: '#4db8ff',
};

const lightColors = {
  bg: '#F6F8F6',
  bg2: '#FFFFFF',
  bg3: '#ECF1ED',
  fg: '#0B0E0C',
  fgDim: '#4A5A50',
  fgFaded: '#8597... ',
  accent: '#119E57',
  accentBright: '#15B866',
  accentDim: '#0E7A45',
  accentGlow: 'rgba(17, 158, 87, 0.18)',
  accentSubtle: '#D8F3E3',
  bg4: '#E3EAE5',
  line: '#D8E0DA',
  lineStrong: '#B9C6BE',
  warning: '#B36A00',
  danger: '#C62828',
  info: '#0277BD',
};
// fix stray placeholder
lightColors.fgFaded = '#859788';

// "Pure dark": the same layout in neutral black / grey, no green.
const pureColors = {
  bg: '#000000',
  bg2: '#0b0b0b',
  bg3: '#141414',
  bg4: '#1c1c1c',
  fg: '#e8e8e8',
  fgDim: '#8a8a8a',
  fgFaded: '#3d3d3d',
  accent: '#e8e8e8',
  accentBright: '#ffffff',
  accentDim: '#a0a0a0',
  accentGlow: 'rgba(255, 255, 255, 0.18)',
  accentSubtle: 'rgba(255, 255, 255, 0.07)',
  line: 'rgba(255, 255, 255, 0.07)',
  lineStrong: 'rgba(255, 255, 255, 0.16)',
  warning: '#ffb84d',
  danger: '#ff5c5c',
  info: '#4db8ff',
};

// Three themes: terminal green (default), pure dark, clean light.
export const THEMES = [
  { id: 'terminal', label: 'Terminal' },
  { id: 'dark', label: 'Pure dark' },
  { id: 'light', label: 'Light' },
];
const PALETTES = { terminal: darkColors, dark: pureColors, light: lightColors };

function savedTheme() {
  try {
    const s = ls('settings') || {};
    if (s.theme && PALETTES[s.theme]) return s.theme;
    return s.lightTheme ? 'light' : 'terminal';
  } catch (e) {
    return 'terminal';
  }
}

const typography = {
  mono: MONO,
  bold: MONO_BOLD,
  display: MONO_BOLD,
  size: 15,
  weight: '500',
  lineHeight: 20,
};

const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  base: 16,
  lg: 20,
  xl: 28,
  xxl: 40,
};

// Original screens (ChatScreen, OnboardingScreen) read `radii` (plural) with
// .sm / .md; keep `radius` as an alias so both names resolve.
const radii = { sm: 6, md: 10, base: 10, lg: 16, pill: 999 };
const radius = radii;

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const [themeName, setThemeName] = useState(savedTheme);
  const dark = themeName !== 'light';
  const setDark = useCallback((d) => setThemeName(d ? 'terminal' : 'light'), []);
  const value = useMemo(() => {
    const colors = PALETTES[themeName] || darkColors;
    // Nested `theme` object for the original screens/App.jsx
    // (`const { theme, isDark } = useTheme(); theme.colors...`), PLUS the flat
    // tokens for the reconstructed screens/components
    // (`const { colors, typography, spacing } = useTheme()`). Returning both
    // shapes keeps every consumer working.
    const theme = { colors, typography, spacing, radii, radius, dark };
    return {
      dark,
      isDark: dark,
      setDark,
      themeName,
      setThemeName,
      colors,
      typography,
      spacing,
      radii,
      radius,
      theme,
    };
  }, [dark, themeName, setDark]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    // Safe default if used outside a provider (e.g. during early boot).
    const colors = darkColors;
    const theme = { colors, typography, spacing, radii, radius, dark: true };
    return {
      dark: true,
      isDark: true,
      setDark: () => {},
      colors,
      typography,
      spacing,
      radii,
      radius,
      theme,
    };
  }
  return ctx;
}

export default { ThemeProvider, useTheme };
