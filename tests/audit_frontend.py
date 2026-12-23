"""Static & DOM Integrity Audit for HomeSaver AI Frontend (Phase 2)."""
import os
import re
from collections import Counter

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
html = open(os.path.join(BASE_DIR, "index.html"), encoding="utf-8").read()
app = open(os.path.join(BASE_DIR, "app.js"), encoding="utf-8").read()
css = open(os.path.join(BASE_DIR, "styles.css"), encoding="utf-8").read()

html_ids = re.findall(r'id=["\']([^"\']+)["\']', html)
dup_ids = [k for k, v in Counter(html_ids).items() if v > 1]
html_id_set = set(html_ids)

js_ids = set(re.findall(r'\$\(["\']([^"\']+)["\']\)', app))
js_ids |= set(re.findall(r'getElementById\(["\']([^"\']+)["\']\)', app))
missing_in_html = sorted(js_ids - html_id_set)

unguarded = []
for i, line in enumerate(app.splitlines(), 1):
    for m in re.finditer(r'\$\(["\']([^"\']+)["\']\)\.(addEventListener|textContent|value|classList|style|innerHTML|disabled|focus|scrollTop)', line):
        if m.group(1) not in html_id_set:
            unguarded.append((i, m.group(1), line.strip()[:100]))

inner_htmls = []
for i, line in enumerate(app.splitlines(), 1):
    if "innerHTML" in line or "insertAdjacentHTML" in line:
        inner_htmls.append((i, line.strip()[:115]))

raw_fetches = []
for i, line in enumerate(app.splitlines(), 1):
    if re.search(r'(?<![a-zA-Z0-9_])fetch\(', line):
        raw_fetches.append((i, line.strip()[:115]))

data_cmds = sorted(set(re.findall(r'data-cmd=["\']([^"\']+)["\']', html)))
data_views = sorted(set(re.findall(r'data-view=["\']([^"\']+)["\']', html)))
section_views = sorted(set(re.findall(r'<section[^>]+id=["\']([^"\']+)["\']', html)))

print(f"LINES: index.html={len(html.splitlines())}, app.js={len(app.splitlines())}, styles.css={len(css.splitlines())}")
print("DUPLICATE_HTML_IDS:", dup_ids)
print("MISSING_IN_HTML:", missing_in_html)
print("UNGUARDED_MISSING:", unguarded)
print("DATA_VIEWS:", data_views, "vs SECTIONS:", section_views)
print("DATA_CMDS:", data_cmds)
print(f"RAW_FETCHES ({len(raw_fetches)}):")
for rf in raw_fetches:
    print("  FETCH", rf)
print(f"INNER_HTML ({len(inner_htmls)}):")
for ih in inner_htmls:
    print("  HTML", ih)
