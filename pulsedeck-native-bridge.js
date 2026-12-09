// Include this after Capacitor is initialized. Do not silently fall back to browser file APIs.
const PulseDeckNativeFiles = {
  available() { return !!window.Capacitor?.Plugins?.NativeMusicFiles; },
  async chooseFolder() {
    if (!this.available()) throw new Error('Open PulseDeck in its Android app to access original folders.');
    return window.Capacitor.Plugins.NativeMusicFiles.chooseMusicFolder();
  },
  async list(treeUri) {
    if (!this.available()) throw new Error('Native Android folder access is unavailable.');
    return window.Capacitor.Plugins.NativeMusicFiles.listAudioFiles({treeUri});
  },
  async move(sourceUri, destinationTreeUri, folder, fileName) {
    if (!this.available()) throw new Error('Native Android folder access is unavailable.');
    return window.Capacitor.Plugins.NativeMusicFiles.moveAudioFile({sourceUri,destinationTreeUri,folder,fileName});
  }
};
window.PulseDeckNativeFiles = PulseDeckNativeFiles;
