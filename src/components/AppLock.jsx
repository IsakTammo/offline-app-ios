/**
 * AppLock — what has to be out of the way while the passcode is asked for.
 *
 * The passcode screen (PinOverlay) is an ordinary view on top of the app. iOS
 * itself puts some things above every view: the keyboard, which stays with the
 * field that had it, every Modal, and its own screens (a video, the share
 * sheet, a question). While the app is locked none of them is on the screen.
 * What was open is there again after the right passcode.
 *
 * Every dialog of the app uses the Modal from here, not the one of React Native.
 */
import React, { createContext, useContext, useLayoutEffect, useState } from 'react';
import { AppState, Keyboard, Modal as PlainModal } from 'react-native';
import { clearForLock } from '../native/CallKitModule';
import { setLockShown } from '../services/passcode';

const LockContext = createContext(false);
export const LockProvider = LockContext.Provider;

/** Is the passcode screen in front of the app? */
export const useLocked = () => useContext(LockContext);

/** Takes the keyboard and iOS's own screens away while locked, also when one comes back or comes late. */
export function useLockGuard(locked) {
  // In the layout effect: the app is on its way to the background when it is
  // locked, and iOS may stop it before an ordinary effect runs.
  useLayoutEffect(() => {
    setLockShown(locked);
    if (!locked) return undefined;
    const clear = () => { Keyboard.dismiss(); clearForLock(); };
    clear();
    const subs = [
      Keyboard.addListener('keyboardWillShow', clear),
      AppState.addEventListener('change', (next) => { if (next === 'active') clear(); }),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [locked]);
}

/** React Native's Modal, gone while the app is locked. */
export function Modal({ visible = true, animationType, ...rest }) {
  const locked = useLocked();
  // Two steps, one right after the other: first without its animation, then
  // gone. In one step it would fade away in front of the passcode screen.
  const [away, setAway] = useState(locked);
  useLayoutEffect(() => { setAway(locked); }, [locked]);
  return <PlainModal {...rest} visible={visible && !(locked && away)} animationType={locked ? 'none' : animationType} />;
}
