/**
 * App entry point.
 *
 * gesture-handler MUST be imported first. The registered component name
 * ("OfflineApp") must match the moduleName in ios AppDelegate and the
 * Android MainActivity.getMainComponentName(). app.json keeps them in one place.
 */
import 'react-native-gesture-handler';
import 'react-native-get-random-values';
// Hermes has no TextDecoder: every decrypt needs it (see the file).
import './src/polyfills/textcoding';
import { AppRegistry } from 'react-native';
import App from './src/App';
import { name as appName } from './app.json';

AppRegistry.registerComponent(appName, () => App);
