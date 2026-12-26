/**
 * Toast — lightweight transient messages.
 *
 * API (pinned by usage):
 *   <ToastProvider>…</ToastProvider>
 *   const toast = useToast();  toast.show('message'[, { duration }])
 *
 * NOTE: reconstructed from usage (ToastProvider / useToast / toast.show(...)).
 */

import React, { createContext, useContext, useCallback, useRef, useState } from 'react';
import { Animated, View, Text, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';

const ToastContext = createContext({ show: () => {} });

export function ToastProvider({ children }) {
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  const [msg, setMsg] = useState(null);
  const opacity = useRef(new Animated.Value(0)).current;
  const timer = useRef(null);

  const show = useCallback((message, opts = {}) => {
    const duration = opts.duration || 2200;
    setMsg(String(message));
    Animated.timing(opacity, { toValue: 1, duration: 160, useNativeDriver: true }).start();
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      Animated.timing(opacity, { toValue: 0, duration: 220, useNativeDriver: true }).start(() => setMsg(null));
    }, duration);
  }, [opacity]);

  return (
    <ToastContext.Provider value={{ show }}>
      {children}
      {msg != null && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.wrap,
            { opacity, bottom: insets.bottom + 40 },
          ]}
        >
          <View style={[styles.pill, { backgroundColor: colors.bg3, borderColor: colors.lineStrong }]}>
            <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 13 }}>{msg}</Text>
          </View>
        </Animated.View>
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  pill: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: '86%',
  },
});

export default { ToastProvider, useToast };
