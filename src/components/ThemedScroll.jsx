/**
 * Lists and scroll views with Offline's own scroll bar instead of the iOS
 * one: a thin rounded bar in the theme's accent colour that shows while you
 * scroll and fades out after.
 *
 *   <ThemedFlatList data={...} renderItem={...} />
 *   <ThemedScrollView contentContainerStyle={...}>...</ThemedScrollView>
 *
 * Every FlatList / ScrollView prop works as before (onScroll included).
 */
import React, { useRef, useState, useCallback, forwardRef } from 'react';
import { View, Animated, FlatList, ScrollView, StyleSheet } from 'react-native';
import { useTheme } from '../theme';

const MIN_BAR = 36;
const WIDTH = 3;
const HIDE_AFTER_MS = 900;

function makeThemed(Inner) {
  const AnimatedInner = Animated.createAnimatedComponent(Inner);
  return forwardRef(function Themed(props, ref) {
    const { colors } = useTheme();
    const { style, onScroll, onContentSizeChange, onLayout, onScrollBeginDrag, onMomentumScrollEnd, onScrollEndDrag, barInset = 0, ...rest } = props;
    const y = useRef(new Animated.Value(0)).current;
    const opacity = useRef(new Animated.Value(0)).current;
    const hideTimer = useRef(null);
    const [contentH, setContentH] = useState(0);
    const [viewH, setViewH] = useState(0);

    const show = useCallback(() => {
      if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null; }
      Animated.timing(opacity, { toValue: 1, duration: 120, useNativeDriver: true }).start();
    }, [opacity]);
    const hideSoon = useCallback(() => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      hideTimer.current = setTimeout(() => {
        Animated.timing(opacity, { toValue: 0, duration: 350, useNativeDriver: true }).start();
      }, HIDE_AFTER_MS);
    }, [opacity]);

    const handleScroll = Animated.event([{ nativeEvent: { contentOffset: { y } } }], {
      useNativeDriver: true,
      listener: onScroll,
    });

    const track = Math.max(0, viewH - barInset * 2);
    const scrollable = contentH > viewH + 1 && track > MIN_BAR;
    const barH = scrollable ? Math.max(MIN_BAR, (track * viewH) / contentH) : 0;
    const maxScroll = Math.max(1, contentH - viewH);
    const translateY = y.interpolate({
      inputRange: [0, maxScroll],
      // An inverted list (chat) starts at the bottom.
      outputRange: rest.inverted ? [Math.max(0, track - barH), 0] : [0, Math.max(0, track - barH)],
      extrapolate: 'clamp',
    });

    return (
      <View style={[styles.wrap, style]}>
        <AnimatedInner
          ref={ref}
          {...rest}
          style={styles.fill}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={16}
          onScroll={handleScroll}
          onScrollBeginDrag={(e) => { show(); if (onScrollBeginDrag) onScrollBeginDrag(e); }}
          onScrollEndDrag={(e) => { hideSoon(); if (onScrollEndDrag) onScrollEndDrag(e); }}
          onMomentumScrollEnd={(e) => { hideSoon(); if (onMomentumScrollEnd) onMomentumScrollEnd(e); }}
          onContentSizeChange={(w, h) => { setContentH(h); if (onContentSizeChange) onContentSizeChange(w, h); }}
          onLayout={(e) => { setViewH(e.nativeEvent.layout.height); if (onLayout) onLayout(e); }}
        />
        {scrollable ? (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.bar,
              {
                top: barInset,
                height: barH,
                backgroundColor: colors.accent,
                shadowColor: colors.accent,
                opacity: Animated.multiply(opacity, 0.85),
                transform: [{ translateY }],
              },
            ]}
          />
        ) : null}
      </View>
    );
  });
}

export const ThemedFlatList = makeThemed(FlatList);
export const ThemedScrollView = makeThemed(ScrollView);

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  fill: { flex: 1 },
  bar: {
    position: 'absolute',
    right: 3,
    width: WIDTH,
    borderRadius: WIDTH,
    shadowOpacity: 0.6,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 0 },
  },
});
