"""Write data/heimdall/layouts/s7.json from the game's Season 7 city table.

usage: python tools/gen_s7_layout.py <season_city_s7.json> <en.json> <table version> [out.json]

<season_city_s7.json> is the watcher's decode_tables.py output ({"rows": [...]})
for a hot-update table archive; <en.json> is the decoded English locale. Every
Season 7 server uses this one S3-style layout on its own 1000x1000 map.

Coordinates: the table's location is the in-game X|Y; on the wire (and on the
Heimdall page, which draws bases at their packed positions) x is one more.
Checked on 2026-11-24 against server 100: 60 of 60 structures sat at x + 1.

Footprints: core is the building (the table's size). Zone is the grey square
no base centre may enter, 2 * city_field - 1 tiles: field 8 gives Season 6's
known 15, and on 1,162 Season 7 bases no centre was inside any zone.
"""
import json
import sys

KINDS = {1: "city", 2: "cannon", 3: "capitol", 4: "stronghold", 5: "tradepost", 6: "cannon", 11: "temple", 12: "console"}
ORDER = ["capitol", "cannon", "city", "temple", "stronghold", "tradepost", "console"]


def main():
    table, locale, version = sys.argv[1], sys.argv[2], sys.argv[3]
    out = sys.argv[4] if len(sys.argv) > 4 else "data/heimdall/layouts/s7.json"
    rows = json.load(open(table, encoding="utf-8"))["rows"]
    names = json.load(open(locale, encoding="utf-8"))
    footprints, structures = {}, []
    for row in rows:
        kind = KINDS.get(int(row["type"]))
        if kind is None:
            sys.exit(f"row {row['id']}: unknown type {row['type']}")
        core = int(row["size"])
        field = int(row["city_field"]) if row.get("city_field") else 0
        print_ = {"core": core, "zone": 2 * field - 1 if field else core}
        if footprints.setdefault(kind, print_) != print_:
            sys.exit(f"row {row['id']}: {kind} footprint {print_} differs from {footprints[kind]}")
        x, y = (int(v) for v in row["location"].split("|"))
        name = names.get(row["name"], "")
        if not name:
            sys.exit(f"row {row['id']}: no English name for {row['name']}")
        structures.append([kind, name, int(row["level"]), x + 1, y, ""])
    structures.sort(key=lambda s: (ORDER.index(s[0]), -s[4], s[3]))
    head = {
        "version": 1,
        "season": 7,
        "source": f"Game config table season_city_s7 (hot-update table {version}): {len(structures)} structures, the same on every Season 7 server.",
        "note": "x, y is a structure's centre in packed-position coordinates (in-game X + 1, Y), the frame the page draws bases in. Footprints are tile widths of the core and of the grey square no base centre may enter (2 * city_field - 1).",
        "footprints": {kind: footprints[kind] for kind in ORDER},
        "columns": ["kind", "name", "level", "x", "y", "buff"],
    }
    lines = ["{"]
    for key, value in head.items():
        if key == "footprints":
            lines.append('  "footprints": {')
            items = [f'    "{k}": {{ "core": {v["core"]}, "zone": {v["zone"]} }}' for k, v in value.items()]
            lines.append(",\n".join(items))
            lines.append("  },")
        else:
            lines.append(f"  {json.dumps(key)}: {json.dumps(value, ensure_ascii=False)},")
    lines.append('  "structures": [')
    lines.append(",\n".join("    " + json.dumps(s, ensure_ascii=False, separators=(",", ":")) for s in structures))
    lines.append("  ]")
    lines.append("}")
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    print(f"{out}: {len(structures)} structures", {k: sum(1 for s in structures if s[0] == k) for k in ORDER})


if __name__ == "__main__":
    main()
