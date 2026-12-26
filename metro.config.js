const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Metro config. svg handling is left to the default (react-native-svg renders
 * at runtime from JS; we do not transform .svg files). If you later switch to
 * svg-as-component imports, add react-native-svg-transformer here.
 */
const config = {};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
