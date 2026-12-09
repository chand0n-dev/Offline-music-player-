import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'com.pulsedeck.music',
  appName: 'PulseDeck',
  webDir: '.',
  bundledWebRuntime: false,
  server: { androidScheme: 'https' }
};
export default config;
