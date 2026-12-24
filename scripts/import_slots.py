"""Turn the organisers' eventwise slotting sheet into data/slots.json: our own performance and practice times.

Usage: python scripts/import_slots.py "<slotting sheet>.xlsx"     (needs: pip install openpyxl)
Works with the offline codes (923_A) or the IIT names (IIT Roorkee_A). The server loads the file when it starts.
Where a slot falls outside the hours in data/schedule.json, that session's hours are corrected here too.
"""
import json, re, sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
import openpyxl

OURS = re.compile(r"^(?:923|IIT Roorkee)_([A-Z])$")
TEAM = re.compile(r"^(?:\d{3}|IIT .+)_[A-Z]$")
IST = timezone(timedelta(hours=5, minutes=30))
DATA = Path(__file__).parent.parent / "data"
MIN = 60_000
NAMES = {"Vocal Solo": "Solo Singing", "Monoact": "Mono Act", "Standup": "Stand-up", "Cookoff": "Cook Off", "Pair On Stage": "Pair on Stage",
         "English Slam Poetry": "English Poetry Slam", "Hindi Slam Poetry": "Hindi Poetry Slam"}
schedule = json.loads((DATA / "schedule.json").read_text())["sessions"]
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
ms = lambda d: int(d.timestamp() * 1000)
local = lambda t: datetime.fromtimestamp(t / 1000, IST)
day_of = lambda t: (local(t) - timedelta(hours=4)).day - 25  # a festival day runs 4 am to 4 am
clock = lambda t: local(t).strftime("%I:%M %p").lstrip("0").lower().replace(":00", "")


def day_number(v):
    """The day in December, from a date cell, '26/12/26' or 'Group Dance 26th December'."""
    if isinstance(v, datetime): return v.day
    m = re.match(r"(\d+)/12/", str(v)) or re.search(r"(\d+)(?:st|nd|rd|th) December", str(v))
    return int(m[1]) if m else None

def minutes(v):
    """Minutes after midnight, from a time cell or '9am', '1:10 PM'."""
    if isinstance(v, str):
        m = re.match(r"\s*(\d+)(?::(\d+))?\s*([ap])m", v, re.I)
        return int(m[1]) % 12 * 60 + int(m[2] or 0) + (720 if m[3].lower() == "p" else 0)
    return v.hour * 60 + v.minute

def at(day, mins): return ms(datetime(2026, 12, day, tzinfo=IST) + timedelta(minutes=mins))


rows = []  # every team in the sheet: name, kind, team, start, length, extras
def add(name, kind, team, day, start, end, **extra):
    rows.append(dict(name=name, kind=kind, team=team, start=at(day, start), length=(end - start) % 1440, **extra))

book = openpyxl.load_workbook(sys.argv[1], data_only=True)
untimed = []
for ws in book:
    name = NAMES.get(ws.title, ws.title)
    cell = lambda r, c: ws.cell(r, c).value
    def above(r, c, test):
        """The nearest cell at or above this one that passes the test."""
        return next((cell(k, c) for k in range(r, 0, -1) if cell(k, c) is not None and test(cell(k, c))), None)
    for line in ws.iter_rows():
        for x in line:
            if not (isinstance(x.value, str) and TEAM.match(x.value)): continue
            r, c, team = x.row, x.column, x.value
            if name == "JAM":
                room = re.search(r"Venue: (\S+)", cell(1, 1))[1].replace("-", " ")
                add(name, "event", team, day_number(cell(r, 1)), minutes(cell(r, 2)), minutes(cell(r, 3)), part=cell(r, 4), venue=room)
            elif name in ("Mushaira", "English Poetry Slam", "Hindi Poetry Slam"):
                # Only a block of about two hours is given. Its teams share it equally, which comes to 8 minutes each.
                block = above(r, 1, lambda v: "Slot" in str(v)); top = next(k for k in range(r, 0, -1) if cell(k, 1) == block)
                a, b = (minutes(p) for p in re.search(r"\((.+?) - (.+?)\)", block).groups())
                size = 1
                while isinstance(cell(top + size, 2), (int, float)) and cell(top + size, 1) is None: size += 1
                each = (b - a) / size; assert each == 8, (name, block, size)
                day = local(next(s["start"] for s in schedule if s["name"] == name)).day  # the sheet has no date
                add(name, "event", team, day, a + (r - top) * 8, a + (r - top + 1) * 8,
                    note=f"Approximate time: we are number {int(cell(r, 2))}, in the {clock(at(day, a))} to {clock(at(day, b))} block, at 8 min a team.")
            elif name in ("Cook Off", "Mixology", "Tag Team"):
                a, b = (minutes(p) for p in above(r, 2, lambda v: "-" in str(v)).split("-"))
                add(name, "event", team, day_number(cell(r, 1)), a, b)
            else:
                heading = next(k for k in range(r, 0, -1) if cell(k, c) == "Team ID")
                cols = {}
                for k in range(c - 1, 0, -1):
                    if cell(heading, k) in (None, "Team ID"): break
                    cols[cell(heading, k)] = k
                first = min(cols.values())
                title = above(r, first, lambda v: name in str(v) or v in ("Practice", "PERFORMANCE")) or ""
                kind = "practice" if "Practice" in title else "event"
                start, end = cell(r, cols["Start Time"]), cell(r, cols["End Time"])
                if start is None: untimed.append((name, kind, team)); continue
                add(name, kind, team, day_number(cell(r, cols["Date"]) if "Date" in cols else title), minutes(start), minutes(end))

# ---------- put each time into the app's sessions ----------
hours, days = {}, defaultdict(set)
for x in rows:
    key = (x["name"], x["kind"], day_of(x["start"])); end = x["start"] + x["length"] * MIN
    a, b = hours.get(key, (x["start"], end)); hours[key] = (min(a, x["start"]), max(b, end)); days[key[:2]].add(key[2])
changed, slots = {}, []
def session_for(x):
    day, end = day_of(x["start"]), x["start"] + x["length"] * MIN
    same = [changed.get(s["id"], s) for s in schedule if (s["name"], s["kind"], s["day"]) == (x["name"], x["kind"], day)]
    base = f'{slug(x["name"])}-{x["kind"]}-d{day}-1'
    if not same and base in changed: same = [changed[base]]
    for s in same:
        if s["start"] <= x["start"] and end <= s["end"]: return s["id"]
    a, b = hours[x["name"], x["kind"], day]
    if same:
        assert len(same) == 1, x
        old = same[0]; was = f"The organisers' main schedule says {clock(old['start'])} to {clock(old['end'])}."
    else:
        old = next((s for k in (x["kind"], "practice", "event") for s in schedule if (s["name"], s["kind"]) == (x["name"], k)))
        old = dict(id=base, name=x["name"], kind=x["kind"], group=old["group"], day=day, venues=old["venues"])
        was = "This session is only in the organisers' slotting sheet, not in their main schedule."
    changed[old["id"]] = {**old, "start": a, "end": b, "check": was}
    return old["id"]

mine = sorted((x for x in rows if OURS.match(x["team"])), key=lambda x: x["start"])
teams = defaultdict(set)
for x in mine: teams[x["name"], x["kind"]].add(x["team"])
for x in mine:
    letter, sid = OURS.match(x["team"])[1], session_for(x)
    label = ", ".join(filter(None, [f"Team {letter}" if len(teams[x["name"], x["kind"]]) > 1 else "", x.get("part", "")]))
    slots.append(dict(id=f"{sid}-{letter.lower()}", sessionId=sid, start=x["start"], length=x["length"], label=label, venue=x.get("venue", ""), note=x.get("note", "")))
# Sessions in the main schedule on days when the slotting sheet has nobody. JAM's second day has no teams yet.
for s in schedule:
    on = days.get((s["name"], s["kind"]))
    if on and s["day"] not in on and s["name"] != "JAM" and s["id"] not in changed:
        listed = " and ".join(str(25 + d) for d in sorted(on))
        changed[s["id"]] = {**s, "check": f"The organisers' slotting sheet has this on {listed} Dec only."}

assert len({s["id"] for s in slots}) == len(slots)
(DATA / "slots.json").write_text(json.dumps(dict(sessions=list(changed.values()), slots=slots), indent=1, ensure_ascii=False) + "\n")
f = lambda t: local(t).strftime("%d %H:%M")
print(len(rows), "teams with a time in the sheet;", len(slots), "are ours")
for s in slots: print(f(s["start"]), f(s["start"] + s["length"] * MIN), s["sessionId"], "|", s["label"], "|", s["venue"], "|", s["note"])
for s in changed.values(): print("SESSION", s["id"], f(s["start"]), f(s["end"]), s["venues"], s["check"])
for u in untimed:
    if OURS.match(u[2]): print("NO TIME IN THE SHEET", *u)
