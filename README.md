# PulseDeck 2.1 — AI Music Manager upgrade

This is an upgrade of the existing PulseDeck PWA. It preserves the offline player and adds personal Gemini-powered music analysis and automatic language/genre playlists.

## Preserved player features
- Offline audio playback and imported library
- Album artwork, queue, playlists and favourites
- Equalizer, themes, lyrics/subtitles, backup and restore

## New AI features
- Choose a name for your AI music agent
- Enter and test your own Gemini API key inside AI Music Manager
- Analyse imported audio files with Gemini when the file is 18 MB or smaller; larger files are classified from available metadata only
- Classifications are restricted to Hindi, English or Unsorted
- Detect a music genre and mood tags
- Automatically generate playlists for each detected genre under Hindi and English
- Export classification results

## Configure Gemini
1. Host this folder over HTTPS or localhost.
2. Open PulseDeck → AI Music Manager.
3. Set the agent name and paste your Gemini API key into the password field.
4. Select Save AI settings, then Test connection.
5. Select Analyse my music.

**API key privacy:** The key is stored in this browser profile's IndexedDB and is sent directly to Google's Gemini API when you use AI features. It is not included in the source ZIP or sent to a PulseDeck backend. This is convenient for a personal device but is not equivalent to Android Keystore protection. Do not use this on a shared device or publish the configured browser profile. You can remove the key in the app. Never send your API key in a chat.

## Important Android limitation
This package remains a PWA, not a native Android APK. The current browser build analyses songs imported into PulseDeck and creates smart playlists in the app. Reliable physical movement of original Android music files requires a native Android Storage Access Framework bridge; that is not included in this package. The old browser-only directory organizer has been disabled rather than presenting it as reliable Android folder access.

## Classification notes
- Audio is included in the Gemini request only when the imported file is 18 MB or smaller. The app sends the audio to Google for analysis; it is not processed entirely offline.
- Larger files use metadata only.
- Unknown language, unknown genre or low-confidence results remain Unsorted.
- Confidence is an AI estimate, not a measured 90% accuracy guarantee. Verify a sample before relying on bulk classification.
- The app does not claim to have moved original files.

## Run locally
Serve this directory over localhost:

```bash
python -m http.server 8080
```

Then open `http://localhost:8080`.


## PulseDeck 2.2 Android native storage upgrade

This release adds a Capacitor Android project configuration and a native Storage Access Framework plugin source for selecting folders, recursively listing audio files, and moving files with copy/verify/delete safeguards. See `android-native/README.md`.

This is not yet a compiled APK. The native plugin must be copied into the generated Capacitor Android app, registered in `MainActivity`, then built and tested in Android Studio. Do not use bulk move until tested on copies and an undo journal is connected.
