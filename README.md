# IICM schedule app

Shows every event, our performance time inside it, a countdown, delays and clashes. Participants need no login.

- **Run it here:** `npm install`, then `npm start`, then open http://localhost:3000
- **Settings:** `.env` holds the admin passcode (`ADMIN_CODE`) and the name shown at the top (`TEAM_NAME`). Restart after changing it.
- **Preview another moment:** http://localhost:3000/?now=2026-12-27T14:00 (this computer only)
- **Revised sheet from the organisers:** `pip install openpyxl`, then `python scripts/import_schedule.py "<sheet>.xlsx"`. Slots already entered stay attached to their events, as long as the event keeps its name and day.
- **Tests:** `npm test`
- **Hosting:** `render.yaml` describes the server and database. Live changes are kept in the database; without `DATABASE_URL` they go to `data/state.json`.

Font: Anek Latin, SIL Open Font License (`public/anek-LICENSE.txt`).
