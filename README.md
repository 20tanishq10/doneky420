# IICM schedule app

Shows every event, our performance time inside it, a countdown, delays and clashes. Only people on the contingent list can sign in, with their enrollment and phone numbers.

- **Run it here:** `npm install`, then `npm start`, then open http://localhost:3000
- **Settings:** `.env` holds the admin passcode (`ADMIN_CODE`) and the name shown at the top (`TEAM_NAME`). Restart after changing it.
- **Participants:** `python scripts/make_participants.py "<contingent sheet>.xlsx"` writes `data/participants.json`; an admin uploads it under Admin > Participants. Phone numbers are stored only as salted hashes, and no other personal columns are read. The file is ignored by git: keep it that way.
- **Admins:** Admin > Participants > Make admin. The passcode (`ADMIN_CODE`) is for setting up the first admin and as a backup.
- **Preview another moment:** http://localhost:3000/?now=2026-12-27T14:00 (this computer only)
- **Revised sheet from the organisers:** `pip install openpyxl`, then `python scripts/import_schedule.py "<sheet>.xlsx"`. Slots already entered stay attached to their events, as long as the event keeps its name and day.
- **Our times:** `python scripts/import_slots.py "<slotting sheet>.xlsx"` writes `data/slots.json`, which the server loads when it starts. Delays, edits and removals made in the app are kept, unless a newer sheet changes that same slot. Run it again after importing a revised main schedule.
- **Events without a time of ours:** if the slotting sheet has no slot for an event in any session, the full time of each session counts as our slot, for countdowns, reminders and clashes. An exact slot replaces it as soon as there is one.
- **Leaderboard:** the server reads the LEADERBOARD tab of the judges' score sheet once a minute (`leaderboard.js`) and keeps the last good copy. The sheet must stay shared with anyone who has the link. Set `LEADERBOARD_CSV` to use another sheet.
- **Notifications:** people turn them on from the Now page. The server sends reminders 1 hour and 15 minutes before each slot, and 3 hours and 1 hour before each submission deadline, an alert when an admin changes a time, and one when an event's scores appear in the judges' sheet and have not changed for 3 minutes (`results.js`), sent to everyone with notifications on: our place, points and overall change, repeated only if our own result is corrected. On an iPhone the app must be added to the Home Screen first. The keys are made on first start and kept with the live changes. On Render the server visits itself every 10 minutes until the festival ends, because a sleeping free server would miss reminders.
- **Tests:** `npm test`
- **Hosting:** `render.yaml` describes the server and database. Live changes are kept in the database; without `DATABASE_URL` they go to `data/state.json`.

Font: Anek Latin, SIL Open Font License (`public/anek-LICENSE.txt`).
