import type { CapacitorConfig } from '@capacitor/cli'

// No server.url here on purpose: the deployment origin is chosen at runtime
// through the server-configuration activity and injected into the Capacitor
// bridge by MainActivity. Keeping a build-time URL would silently reintroduce
// a hardcoded deployment for anyone who forgets the environment variable.

const config: CapacitorConfig = {
  appId: 'com.coharness',
  appName: 'CoHarness',
  webDir: 'dist',
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
}

export default config
