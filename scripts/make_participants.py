"""Turn the contingent sheet into a sign-in list for the app.

Usage: python scripts/make_participants.py "<contingent sheet>.xlsx"     (needs: pip install openpyxl)
Writes data/participants.json, which an admin uploads in the app under Admin > Participants.
Only name, enrollment number and events are copied. Phone numbers are stored as salted one-way
hashes; Aadhaar, age, gender and travel columns are never read into the output.
"""
import hashlib, json, os, re, sys
from collections import Counter
from pathlib import Path
import openpyxl

root = Path(__file__).parent.parent
schedule = json.loads((root / "data/schedule.json").read_text())
key = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
EVENTS = {key(n): n for n in {s["name"] for s in schedule["sessions"]} | {d["event"] for d in schedule["deadlines"]}}
EVENTS |= {key(k): v for k, v in {
    "Street": "Street Play", "Stage": "Stage Play", "Duet": "Just Duet", "Monologue": "Mono Act", "POS": "Pair on Stage",
    "Offline fashion show": "Fashion Show", "Fashion Cup": "Online Modelling", "51h Filmmaking": "51hr Short Film",
    "Street Photography": "Street Photo", "Hindi Slam": "Hindi Poetry Slam", "English Slam": "English Poetry Slam",
    "3D Sculpting": "3D Sculpting Battle", "O3D": "3D Animation", "OGD": "Online Graphic Design",
    "Themed Photography": "Photography Competition", "Online Short Film making": "Online Short Filmmaking"}.items()}
digits = lambda v: re.sub(r"\D", "", str(int(v)) if isinstance(v, float) else str(v))

out = root / "data/participants.json"
# Keep earlier salts, so uploading a corrected list does not sign everyone out.
salts = {p["id"]: p["salt"] for p in json.loads(out.read_text())} if out.exists() else {}
people, unknown = {}, Counter()
for ws in openpyxl.load_workbook(sys.argv[1], data_only=True, read_only=True):
    rows = ws.iter_rows(values_only=True)
    head = [str(v or "").strip().lower() for v in next(rows)]
    col = {k: next((i for i, h in enumerate(head) if h.startswith(p)), None)
           for k, p in dict(name="name", id="enrol", phone="phone", events="events").items()}
    if None in col.values():
        print("Skipped sheet without the expected columns:", ws.title); continue
    for r in rows:
        if not r[col["name"]]: continue
        pid, phone = digits(r[col["id"]]), digits(r[col["phone"]])[-10:]
        if len(pid) != 8 or len(phone) != 10: print("Skipped a row with an unusable enrollment or phone number"); continue
        chosen = []
        for part in str(r[col["events"]] or "").split(","):
            name = EVENTS.get(key(part))
            if name and name not in chosen: chosen.append(name)
            elif not name and part.strip(): unknown[part.strip()] += 1
        salt = salts.get(pid) or os.urandom(12).hex()
        people[pid] = dict(id=pid, name=" ".join(str(r[col["name"]]).split()), salt=salt, events=chosen,
                           hash=hashlib.scrypt(phone.encode(), salt=salt.encode(), n=8192, r=8, p=1, dklen=32).hex())
out.write_text(json.dumps(list(people.values()), ensure_ascii=False))
print(len(people), "people,", sum(not p["events"] for p in people.values()), "without a matching event")
print("Not matched to an event:", dict(unknown))
