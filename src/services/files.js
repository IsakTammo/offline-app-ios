/**
 * Photos, videos and voice messages on this phone (ios/OfflineApp/
 * MediaFiles.swift). They lie on the disk encrypted, each with a key of its
 * own; what is shown or played is opened in memory.
 */
import { NativeModules } from 'react-native';

const native = () => NativeModules.MediaFiles;

/** Seals a plain file at `to` and removes the plain one. */
export const take = (from, to) => native().take(from, to);
/** How many bytes are inside. */
export const size = (path) => native().size(path);
/** Some of it, as base64. */
export const read = (path, offset, length) => native().read(path, offset, length);
/** Opens the pieces of the older way of sending into one sealed file: { pieces, labels, key, path }. */
export const join = (what) => native().join(what);
/** Files from before they were sealed. */
export const sealOld = () => native().sealOld();
/** Removes what recording, picking and converting left behind before this start. */
export const tidy = () => native().tidy();

/** What <Image> takes for a photo in Documents/media. */
export const pictureUri = (name) => 'offline-sealed:///' + name;

/** A sealed file ({ path }) or the sound itself ({ data }, base64). Resolves when it has ended or was stopped. */
export const playVoice = (source) => native().playVoice(source);
export const stopVoice = () => native().stopVoice();
