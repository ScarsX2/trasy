"""Extract Gorzelin <-> Lubin schedule from the KD timetable PDF.

PDF layout:
  - Pages 1-2: Wrocław Główny -> Głogów  (= Gorzelin -> Lubin direction)
  - Pages 3-4: Głogów -> Wrocław Główny  (= Lubin -> Gorzelin direction)

Each page is a multi-column timetable. Stations are rows (Y), trains are columns
(X). A train stops at a station if a time (HH.MM) appears at that (Y, X) — else
`|` (skip) or blank.

Strategy:
  1. Find Y of Gorzelin row and Y of Lubin row (NOT Lubin Stadion).
  2. For each time at column X in the Gorzelin row, look for a time at the same X
     (±15 px) in the Lubin row. Only count columns where BOTH stations stop.
  3. For each matching column, detect day-of-week constraint by scanning above
     for PN-PT / SB-ND markers near X. Default = daily.
"""
import json
import re
import sys
from collections import defaultdict
import pdfplumber

PDF = r"C:\Users\Scars\Documents\Masywny Dom\Software\trasy\data\kd_source.pdf"
OUT_JSON = r"C:\Users\Scars\Documents\Masywny Dom\Software\trasy\data\kd_extracted.json"

HM_RE = re.compile(r"^(\d{1,2})\.(\d{2})$")
COL_TOL = 15  # px

def to_hhmm(s):
    m = HM_RE.match(s)
    if not m: return None
    h, mm = int(m.group(1)), int(m.group(2))
    if 0 <= h <= 24 and 0 <= mm <= 59:
        return f"{h:02d}:{mm:02d}"
    return None

def words_by_row(words, y_tol=2):
    """Group words into rows by rounded Y center."""
    rows = defaultdict(list)
    for w in words:
        y_c = (w["top"] + w["bottom"]) / 2
        key = round(y_c / (y_tol * 2)) * (y_tol * 2)
        rows[key].append(w)
    return {k: sorted(v, key=lambda w: w["x0"]) for k, v in rows.items()}

def find_row_y(rows, station_name, exclude_text=None):
    """Find Y of the row whose left-side word matches station_name and does NOT
    also contain exclude_text (e.g., exclude 'Stadion' to skip Lubin Stadion)."""
    for y, row in sorted(rows.items()):
        # station name is left-positioned, x < 200
        names = [w["text"] for w in row if w["x0"] < 130]
        if station_name in names:
            if exclude_text and exclude_text in names:
                continue
            return y
    return None

def find_lubin_row_y(rows):
    """Lubin (proper) row: the label "Lubin" is in one row but times often
    appear in the row right below (table layout splits label and times).
    Strategy: find a row containing "Lubin" alone (not "Stadion"), then return
    the *next* row that has many time-like cells.
    """
    label_y = None
    for y, row in sorted(rows.items()):
        names = [w["text"] for w in row if w["x0"] < 130]
        if "Lubin" in names and "Stadion" not in names:
            label_y = y
            break
    if label_y is None:
        return None
    # Find next row below with many times
    for y in sorted(k for k in rows if k > label_y):
        n_times = sum(1 for w in rows[y] if to_hhmm(w["text"]))
        if n_times >= 3:
            return y
    return label_y

def times_with_x(row):
    out = []
    for w in row:
        t = to_hhmm(w["text"])
        if t:
            out.append((w["x0"], t))
    return out

def detect_day_constraint(words, x_center, x_tol=COL_TOL, y_max=300):
    """Look in the header area (y < y_max) for PN-PT or SB-ND near x_center."""
    found = set()
    for w in words:
        y_c = (w["top"] + w["bottom"]) / 2
        if y_c > y_max:
            continue
        x_c = (w["x0"] + w["x1"]) / 2
        if abs(x_c - x_center) <= x_tol:
            t = w["text"].strip()
            if t in ("PN-PT", "SB-ND"):
                found.add(t)
    if "PN-PT" in found and "SB-ND" not in found:
        return "weekday"
    if "SB-ND" in found and "PN-PT" not in found:
        return "weekend"
    return "daily"

DAY_BUCKETS = {
    "weekday": ["monday", "tuesday", "wednesday", "thursday", "friday"],
    "weekend": ["saturday", "sunday"],
    "daily":   ["monday", "tuesday", "wednesday", "thursday", "friday",
                "saturday", "sunday"],
}

def process():
    schedule = {
        "toLubin":    defaultdict(set),  # Gorzelin DEPARTURE times
        "toGorzelin": defaultdict(set),  # Lubin DEPARTURE times
    }
    travel = {"toLubin": [], "toGorzelin": []}

    with pdfplumber.open(PDF) as pdf:
        for page_idx, page in enumerate(pdf.pages):
            words = page.extract_words(x_tolerance=1, y_tolerance=1)
            rows = words_by_row(words)
            g_y = find_row_y(rows, "Gorzelin")
            l_y = find_lubin_row_y(rows)
            if g_y is None or l_y is None:
                print(f"page {page_idx+1}: missing Gorzelin or Lubin row", file=sys.stderr)
                continue

            g_times = times_with_x(rows[g_y])
            l_times = times_with_x(rows[l_y])

            # Column match: for each Gorzelin time, find Lubin time at same X
            matched = []
            for gx, gt in g_times:
                best = None
                for lx, lt in l_times:
                    if abs(lx - gx) <= COL_TOL:
                        if best is None or abs(lx - gx) < abs(best[0] - gx):
                            best = (lx, lt)
                if best:
                    matched.append((gx, gt, best[0], best[1]))

            direction = "toLubin" if page_idx < 2 else "toGorzelin"
            print(f"page {page_idx+1} dir={direction}: gorzelin={len(g_times)} lubin={len(l_times)} matched={len(matched)}", file=sys.stderr)

            for gx, gt, lx, lt in matched:
                # x_center for constraint = midpoint
                x_c = (gx + lx) / 2
                constraint = detect_day_constraint(words, x_c)
                if direction == "toLubin":
                    dep_time = gt   # depart Gorzelin
                    arr_time = lt   # arrive Lubin
                else:
                    dep_time = lt   # depart Lubin (going south to Gorzelin)
                    arr_time = gt   # arrive Gorzelin
                for d in DAY_BUCKETS[constraint]:
                    schedule[direction][d].add(dep_time)
                # Compute travel in minutes for statistics
                dh, dm = map(int, dep_time.split(":"))
                ah, am = map(int, arr_time.split(":"))
                delta = (ah * 60 + am) - (dh * 60 + dm)
                if 1 <= delta <= 30:
                    travel[direction].append(delta)

    out = {}
    for direction, days in schedule.items():
        out[direction] = {d: sorted(ts) for d, ts in days.items()}
    print(json.dumps(out, indent=2, ensure_ascii=False))
    # Stats
    for d, vs in travel.items():
        if vs:
            print(f"# {d} travel minutes: min={min(vs)} max={max(vs)} avg={sum(vs)/len(vs):.1f}", file=sys.stderr)
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)

if __name__ == "__main__":
    process()
