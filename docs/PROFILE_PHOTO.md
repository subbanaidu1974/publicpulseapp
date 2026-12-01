# Profile photo (optional)

A person can add a picture of themselves at the end of sign-up, or later from the signed-in Civic page ("Profile photo"). It shows in the top bar next to their display label.

## How it works

| Part | Behaviour |
|---|---|
| Two ways to add one | Choose a picture from the phone, or take one with the camera. The camera button uses the file input's `capture="user"` hint: a phone opens its own camera, a computer without one shows an ordinary file chooser. |
| In the browser | The picture is re-encoded to a small JPEG (longest side 512 px, under about 300 KB). That drops location and camera data and turns HEIC and WebP into JPEG. |
| On the server | `PUT /api/v1/civic/identity/photo` goes through the same intake as issue photos: type read from the bytes, size and dimension caps, safety scan, metadata removed again, AES-256-GCM at rest, per-person daily upload limit. Code: `server/civic/identity/profilePhoto.ts`. |
| Who can see it | Only the person. `GET /identity/photo` returns the caller's own photo (404 for anyone else, 401 signed out, not cacheable). It is never attached to a report and no route serves it to others. |
| One photo | A new photo replaces the old one (row and file). `DELETE /identity/photo` removes it. |
| Retention | Kept while the account exists (not purged with issue photos). Deleted with the account. See `docs/RETENTION.md`. |
| Lite build | The picker is handed to `CivicHome` by the main app only, so the 2G-class lite page does not carry it and has no photo step. |

## Not done, and decisions that are not ours

* **Privacy notice and consent text have not been updated.** A picture of a face is new personal data. The sign-up notice (`ConsentNotice`, purpose `signup`) should say so before this ships to real people. That wording is for counsel.
* **Showing the photo to anyone else** (next to a reply, on a report, to an officer) is not built and needs that notice change first.
* **No moderation.** The photo is private to its owner, so there is no review queue. If it is ever shown to others it will need one.
* The Telugu text is machine-drafted and has not been read by a Telugu speaker.
* The photo cannot be added before the account exists (the upload needs a signed-in session), so it is a step after the PIN.
