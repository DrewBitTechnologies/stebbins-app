# Migration bug log: Directus → PocketBase

Small bugs found while migrating the app to the PocketBase backend (`../stebbins-admin`), on the
`pocketbase-migration` branch. "Also on main" means the bug ships in the current production app.
Add new entries at the top of the relevant section.

## Fixed

### JPEG conversion never ran; photo location not visible to admins
- **Where:** `utility/image-processing.ts` `convertToJpeg` (removed), `utility/report-api.ts`, `utility/file-management.ts`
- **Also on main:** yes.
- **Cause:** `convertToJpeg` called `ImageManipulator.useImageManipulator`, a React hook, from a plain
  async function. Hooks throw outside components, so it failed every time and returned the original
  file. The caller still relabelled the file `image/jpeg` / `.jpg`. GPS survived only because the
  untouched original was uploaded. Directus never extracted the location either (`location` empty,
  `metadata` `{}` on every migrated report file).
- **Fix:** removed the conversion (the iOS picker now converts natively, see below) and upload the
  picked file unchanged, EXIF included. The picker now returns EXIF, and the upload writes
  `"lat, lon"` into the existing `directus_files.location` field so admins can see where each photo was
  taken. Report drafts keep `exif`, so resumed drafts keep the location.
- **Verified (iOS simulator):** a JPEG and a HEIC original (`IMG_0111`, converted to JPEG by the
  picker) both kept GPS, camera model and capture date in the stored file, and `location` matched.
- **Follow-up:** `@lodev09/react-native-exify` and `expo-image-manipulator` are now unused. Removing
  them needs a native rebuild, so do it together with another native change.

### Report photos uploaded as HEIC look missing in the admin
- **Where:** `utility/file-management.ts` `pickFiles`
- **Also on main:** yes (Directus also received HEIC originals).
- **Cause:** the iOS picker handed over the original HEIC file. The bytes were stored correctly, but
  PocketBase only previews JPEG/PNG/GIF/WebP, and most browsers can't show HEIC. The picker also
  reported `image/jpeg` / `IMG_0111.jpg` for HEIC bytes, so the record's `type` and `filename_download` were wrong.
- **Fix:** `preferredAssetRepresentationMode: Compatible`, so iOS converts to JPEG (photos) and
  H.264 (videos) when picking.

### Report photo/video upload fails: "Unsupported FormDataPart implementation"
- **Where:** `utility/report-api.ts` `uploadFile`
- **Also on main:** yes. Any report with an attachment fails to submit.
- **Cause:** Since SDK 57, Expo replaces the global `fetch` with `expo/fetch`, which can't send React
  Native's `{ uri, name, type }` FormData parts.
- **Fix:** upload with `new File(uri).upload(url, { uploadType: MULTIPART, ... })` from `expo-file-system`.
  It streams from disk, so large videos (PocketBase allows up to 500 MB) never load into JS memory.

### Offline map download crashes on partial failure: "Offline pack download error: [object Object]"
- **Where:** `utility/mapbox-utils.ts` `downloadOfflineMap`
- **Also on main:** yes. In release builds this is an uncaught error, which is fatal.
- **Cause:** the `createPack` error callback threw. It runs after `createPack` resolves, outside the
  `try/catch`. A few failed tiles (e.g. "3 of 55 resources failed to load") were enough to trigger it.
  `[object Object]` came from stringifying the error object instead of using `err.message`.
- **Fix:** log a warning with `err.message` instead of throwing. A partial pack still works, and
  missing tiles load online.

### Content fields invisible to the app on PocketBase (backend)
- **Where:** `stebbins-admin/lib/pocketbase.mjs` `fieldFor`
- **Cause:** the generator copied Directus's editor-only `hidden` flag into PocketBase, where `hidden`
  is real access control. `date_updated` (sync), `update.update_signal` (forced resync) and
  `report_files.report_id`/`directus_files_id` were affected. The `report_files` link fields were
  silently saved empty on public create.
- **Fix:** only the credential fields on `directus_users` stay hidden. See `stebbins-admin/docs/app-migration-todo.md`.

### `expo run:ios` fails at `pod install`
- **Where:** `package.json`
- **Cause:** `npm audit fix --force` bumped `expo` and `expo-router` to SDK 58 while every other
  Expo module stayed on 57.
- **Fix:** pinned back to SDK 57 on main (`8528b3f`, tag `v2.0.2-directus`).

## Open

- **Android report photos have no GPS.** Android 10+ strips location from photos given to apps that
  don't hold `ACCESS_MEDIA_LOCATION`, which `app.config.ts` doesn't request. The Android photo picker
  may also strip it. Needs testing on a device with a geotagged photo. Also on main.
- **Restored drafts mark every file as `type: 'image'`** (`app/(tabs)/report.tsx`), including videos.
  Also on main.
- **"Map Updated" alert shows when the download starts, not when it finishes.** `checkMapForUpdate`
  awaits `createPack`, which resolves once the download begins. Also on main.
- **Type error:** `utility/toast-notifications.ts:22`: `number` is not assignable to `Timeout`.
  Also on main.
- **Lint errors** in `contexts/report-draft.tsx` (React Compiler `preserve-manual-memoization`).
  Also on main.
- **`npm audit`:** 6 transitive findings (`decode-uri-component` via `expo-router` → `query-string`,
  and `minimatch` via `@expo/fingerprint`). The only fix npm offers is the SDK 58 bump. Revisit with
  the SDK upgrade.
- **Xcode:** `expo-doctor` wants Xcode ≥ 26.4 for SDK 57 (26.2 installed). Debug builds work. Update
  before archiving for release.

## Before release

- Bump the app version (2.0.2 → 2.1.0) so installed apps wipe their Directus-era cache.
- `.env`: change `EXPO_PUBLIC_API_URL` to `https://stebbins-app-admin.drew-bit.com/api` and remove
  `EXPO_PUBLIC_API_KEY`.
- Production file storage for report uploads (open decision in `stebbins-admin/docs/deployment.md`).
