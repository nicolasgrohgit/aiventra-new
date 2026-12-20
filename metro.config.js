// Sentry's Metro config: Expo's defaults plus a Debug ID stamped into each JS bundle and its
// source map, so Sentry can match a release build's minified stack trace to the uploaded map.
const { getSentryExpoConfig } = require('@sentry/react-native/metro');

module.exports = getSentryExpoConfig(__dirname);
