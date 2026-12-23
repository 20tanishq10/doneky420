"""Turn the organisers' Excel sheet into data/schedule.json.

Usage: python scripts/import_schedule.py "<sheet>.xlsx"     (needs: pip install openpyxl)
Session ids are built from event + type + day + order, so re-importing a revised
sheet keeps the slots already entered in the app attached to the right event.
"""
import json, re, sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
import openpyxl

IST = timezone(timedelta(hours=5, minutes=30))
KINDS = {"FF50F2": "event", "FF00FF": "event", "5AFF63": "practice",
         "00FFFF": "informal", "FF6D01": "ceremony", "1155CC": "other"}
# first row of each day -> (day number, time of the row just below the heading)
DAYS = {10: (0, None), 32: (1, 26), 57: (2, 27), 82: (3, 28), 107: (4, 29)}
NAMES = {
    "monoact": "Mono Act", "pair on stage": "Pair on Stage", "stage play": "Stage Play",
    "street play": "Street Play", "design marathon": "Design Marathon", "standup": "Stand-up",
    "hindi story writ": "Hindi Story Writing", "hindi poetry writ": "Hindi Poetry Writing",
    "english story writ": "English Story Writing", "english poetry writ": "English Poetry Writing",
    "solo singing": "Solo Singing", "tag team": "Tag Team", "cook off": "Cook Off",
    "fashion": "Fashion Show", "spic macay event": "SPIC MACAY event",
    "filmmaking screening - online": "Filmmaking Screening (Online)",
    "filmmaking screening - offline": "Filmmaking Screening (Offline)",
    "filmmaking and photography camera registration": "Camera Registration (Film & Photo)",
}
GROUPS = {
    "Dance": ["Group Dance", "Just Duet", "Street Battle"],
    "Music": ["Band", "Solo Singing", "Classical Solo"],
    "Theatre": ["Stage Play", "Street Play", "Mime", "Mono Act", "Pair on Stage", "Improv", "Stand-up"],
    "Fashion": ["Fashion Show"],
    "Speaking & Literary": ["APD", "JAM", "Mushaira", "English Poetry Slam", "Hindi Poetry Slam",
        "Hindi Story Writing", "Hindi Poetry Writing", "English Story Writing", "English Poetry Writing",
        "Scrabble", "Cryptic Crossword"],
    "Quiz": ["General Quiz", "Sports Quiz", "SBT Quiz", "India Quiz", "TLC Quiz", "MELA Quiz", "HELM Quiz"],
    "Film & Photo": ["Filmmaking Screening (Online)", "Filmmaking Screening (Offline)", "Camera Registration (Film & Photo)"],
    "Digital & Fine Arts": ["3D Sculpting Battle", "Design Marathon", "Photoshop Battle", "Charcoal Art",
        "Live Sketching", "Costume Design", "Canvas Painting"],
    "Culinary": ["Mixology", "Tag Team", "Cook Off"],
}
GROUP_OF = {n: g for g, ns in GROUPS.items() for n in ns}
HOURS = re.compile(r"^\s*(\d+)\s*(hrs?|hours?)\s*$", re.I)
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
ms = lambda d: int(d.timestamp() * 1000)


def row_time(r):
    if r < 32:
        return datetime(2026, 12, 25, 8, tzinfo=IST) + timedelta(hours=r - 12)
    head = max(h for h in DAYS if h < r)
    return datetime(2026, 12, DAYS[head][1], 4, tzinfo=IST) + timedelta(hours=r - head - 1)


def clean(v):
    v = re.sub(r"\(.*?\)", "", str(v)).strip()
    prac = re.search(r":\s*(prac|soundcheck)", v, re.I)
    v = re.sub(r"\s*:\s*(prac|soundcheck)\s*$", "", v, flags=re.I).strip()
    return NAMES.get(v.lower(), v), (prac.group(1).lower() if prac else None)


def colour(c):
    f = c.fill
    return f.fgColor.rgb[2:] if f.fill_type == "solid" and f.fgColor.type == "rgb" else None


wb = openpyxl.load_workbook(sys.argv[1])
ws = wb.worksheets[0]
merged = {}
for m in ws.merged_cells.ranges:
    for r in range(m.min_row, m.max_row + 1):
        merged[(r, m.min_col)] = ws.cell(m.min_row, m.min_col)

blocks = []
for c in range(2, 45):
    venue = re.sub(r"\s+", " ", str(ws.cell(9, c).value)).strip()
    cur = None
    for r in range(12, 132):
        if r in DAYS:
            continue  # day heading: a block may carry on across it
        cell = ws.cell(r, c)
        kind = KINDS.get(colour(merged.get((r, c), cell)))
        if not kind:
            cur = None
            continue
        text = cell.value
        hours = HOURS.match(str(text)) if text else None
        label = clean(text) if text and not hours else None
        if cur and cur["kind"] == kind:
            if label and cur["name"] and (label[0] != cur["name"] or cur["hours"]):
                if label[0] == cur["name"] and r in (58,):   # same event restated under a new day
                    label = None
                else:
                    cur = None
        elif cur:
            cur = None
        if not cur:
            cur = dict(venue=venue, kind=kind, name=None, sub=None, hours=None, r0=r, r1=r)
            blocks.append(cur)
        cur["r1"] = r
        if label and not cur["name"]:
            cur["name"], cur["sub"] = label
            h = re.search(r"\((\d+)\s*hrs?\)", str(text))
            if h: cur["hours"] = int(h.group(1))
        if hours:
            cur["hours"] = int(hours.group(1))

merged_sessions = {}
for b in blocks:
    if not b["name"]:
        print("UNNAMED", b); continue
    s = merged_sessions.setdefault((b["name"], b["kind"], b["r0"]), dict(b, venues=[], ends={}))
    s["venues"].append(b["venue"]); s["ends"][b["venue"]] = b["r1"]
    s["r1"] = max(s["r1"], b["r1"])

sessions, seen = [], defaultdict(int)
for s in sorted(merged_sessions.values(), key=lambda s: (s["r0"], s["name"])):
    start, end = row_time(s["r0"]), row_time(s["r1"]) + timedelta(hours=1)
    day = max(DAYS[h][0] for h in DAYS if h < s["r0"])
    length = (end - start).seconds // 3600 + (end - start).days * 24
    base = f'{slug(s["name"])}-{s["kind"]}-d{day}'
    seen[base] += 1
    out = dict(id=f"{base}-{seen[base]}", name=s["name"], kind=s["kind"], group=GROUP_OF.get(s["name"], "General"),
               day=day, venues=s["venues"], start=ms(start), end=ms(end))
    if s["sub"] == "soundcheck": out["sub"] = "Soundcheck"
    if s["hours"] and s["hours"] != length:
        out["check"] = f'The organisers\' sheet says {s["hours"]} hours but shades {length}.'
        print("CHECK", s["name"], s["kind"], "day", day, start.strftime("%H:%M"), end.strftime("%H:%M"), out["check"])
    if len(set(s["ends"].values())) > 1:
        print("ROOMS DIFFER", s["name"], s["ends"])
    sessions.append(out)

def at(d, h=23, m=59): return ms(datetime(2026, 12, d, h, m, tzinfo=IST))
# From the "Submission and release deadline" tab. "EOD" is taken as 11:59 pm.
D = lambda event, what, when, kind="due", eod=False: dict(event=event, what=what, at=when, kind=kind, **({"eod": True} if eod else {}))
deadlines = [
    D("Group Dance", "Track submission", at(17), eod=True), D("Just Duet", "Track submission", at(18), eod=True),
    D("Stage Play", "Details and requirements", at(20), eod=True), D("Mono Act", "Requirements", at(20), eod=True),
    D("Fashion Show", "Track submission", at(24), eod=True),
    D("Photography Competition", "Submission", at(24), eod=True), D("Online Photostory", "Submission", at(24), eod=True),
    D("Online Short Filmmaking", "Submission", at(25, 18, 0)), D("Street Photo", "Theme release", at(25, 18, 0), "release"),
    D("51hr Short Film", "Theme release", at(25, 21, 0), "release"), D("Online Modelling", "Submission", at(25), eod=True),
    D("Design Marathon", "Problem statement release", at(26, 10, 0), "release"), D("Design Marathon", "Submission", at(27, 10, 0)),
    D("Street Photo", "Submission", at(27), eod=True), D("3D Animation", "Submission", at(27), eod=True),
    D("51hr Short Film", "Submission", at(28, 0, 0)), D("Online Graphic Design", "Submission", at(28), eod=True),
]
for i, d in enumerate(deadlines): d["id"] = f'{slug(d["event"])}-{slug(d["what"])}'
out = Path(__file__).parent.parent / "data" / "schedule.json"
out.write_text(json.dumps(dict(sessions=sessions, deadlines=deadlines), indent=1, ensure_ascii=False))
print(len(sessions), "sessions,", len({s['name'] for s in sessions}), "names")
for s in sessions:
    f = lambda t: datetime.fromtimestamp(t/1000, IST).strftime("%d %H:%M")
    print(s["day"], f(s["start"]), f(s["end"]), s["kind"][:5], s["name"], "|", s["group"], "|", ", ".join(s["venues"]))
