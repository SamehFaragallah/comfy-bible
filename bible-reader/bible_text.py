"""
Turns bible.com chapter HTML into data the app can lay out.

Used by server.py (live text and the saved backup) and by ../download_bible_text.py (which
saves every chapter's HTML and builds the verse_text table). The input is the JSON from
https://nodejs.bible.com/api/bible/chapter/3.1?id={versionId}&reference={USFM}, or the
trimmed copy saved next to the audio as e.g. 43-JHN/JHN.001.text.json.

Output of slim_text():
  blocks    headings {"t": "h", "s": style, "text"}, blank lines {"t": "b"}, and paragraphs or
            poetry lines {"t": "p", "s": style, "items": [{"v": usfm, "n": number, "first": bool,
            "runs": [[text, flags], ...]}]}. Flags: 1 = small caps (LORD), 2 = words of Jesus.
            A row of a list printed as a table (Ezra 2, Nehemiah 7) is a paragraph with style "tr".
  verses    [{"v": "JHN.3.16", "n": "16", "text": "plain text"}] in reading order
  copyright the version's copyright line

Run it on a saved file to see the verses:  python bible_text.py ../NIVUK/43-JHN/JHN.003.text.json
"""

import re
from html.parser import HTMLParser

HEADINGS = {"s", "s1", "s2", "s3", "s4", "ms", "ms1", "ms2", "ms3", "mr", "sr", "r", "sp", "qa", "cl", "d",
            "mt", "mt1", "mt2", "mt3", "is", "is1", "iot", "qd"}
PARAGRAPHS = {"p", "m", "pi", "pi1", "pi2", "pi3", "pmo", "pm", "pmc", "pmr", "mi", "nb", "pc", "pr", "ph", "ph1",
              "ph2", "q", "q1", "q2", "q3", "q4", "qc", "qr", "qm", "qm1", "qm2", "li", "li1", "li2", "li3", "li4",
              "lim", "lim1", "lim2", "tr", "ip", "ipi", "im"}
VOID = {"br", "hr", "img", "meta", "link", "input", "wbr"}
SMALL_CAPS, JESUS = 1, 2


def verse_number(usfm):
    """'JHN.3.16' -> '16'; a combined 'JHN.3.16+JHN.3.17' -> '16-17'."""
    parts = [p.rsplit(".", 1)[-1] for p in usfm.split("+")]
    return parts[0] if len(parts) == 1 else f"{parts[0]}-{parts[-1]}"


class ChapterParser(HTMLParser):
    """Turns bible.com chapter HTML into headings, paragraphs/poetry lines and verse texts."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.blocks = [], []
        self.block = self.item = None
        self.skipping = 0
        self.cells, self.gap = 0, False  # table cells in the current row; space owed before the next cell

    def handle_starttag(self, tag, attrs):
        if tag in VOID:
            return
        cls = (dict(attrs).get("class") or "").split()
        first = cls[0] if cls else ""
        entry = {"tag": tag, "skip": False, "block": False, "verse": False, "flag": 0}
        self.stack.append(entry)
        if self.skipping or first in ("note", "label"):
            if not self.skipping:
                entry["skip"] = True
            self.skipping += entry["skip"]
            return
        if tag == "div":
            if first in HEADINGS:
                self.block = {"t": "h", "s": first, "text": ""}
            elif first in PARAGRAPHS:
                self.block = {"t": "p", "s": first, "items": []}
            elif first == "b":
                self.blocks.append({"t": "b"})
                return
            else:
                return
            entry["block"] = True
            self.blocks.append(self.block)
        elif tag == "tr":
            self.block = {"t": "p", "s": "tr", "items": []}
            entry["block"] = True
            self.blocks.append(self.block)
            self.cells, self.gap = 0, False
        elif tag in ("td", "th"):
            self.cells += 1
            self.gap = self.cells > 1
        elif tag == "span":
            if first == "verse" and self.block is not None and self.block["t"] == "h":
                # A verse inside a title (Habakkuk 3:1): the rest of the title is verse text.
                if self.block["text"].strip():
                    self.block = {"t": "p", "s": self.block["s"], "items": []}
                    self.blocks.append(self.block)
                else:
                    style = self.block["s"]
                    self.block.clear()
                    self.block.update({"t": "p", "s": style, "items": []})
            if first == "verse" and self.block is not None and self.block["t"] == "p":
                usfm = dict(attrs).get("data-usfm") or ""
                self.item = {"v": usfm, "n": verse_number(usfm), "runs": []}
                self.block["items"].append(self.item)
                entry["verse"] = True
            elif first == "sc" or first == "nd":
                entry["flag"] = SMALL_CAPS
            elif first == "wj":
                entry["flag"] = JESUS

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        while self.stack:
            entry = self.stack.pop()
            if entry["skip"]:
                self.skipping -= 1
            if entry["block"]:
                self.block = None
            if entry["verse"]:
                self.item = None
            if entry["tag"] == tag:
                break

    def handle_data(self, data):
        if self.skipping or self.block is None:
            return
        if self.block["t"] == "h":
            self.block["text"] += data
            return
        if self.item is None:
            return
        if self.gap and data.strip():
            data, self.gap = " " + data, False
        flags = 0
        for entry in self.stack:
            flags |= entry["flag"]
        runs = self.item["runs"]
        if runs and runs[-1][1] == flags:
            runs[-1][0] += data
        else:
            runs.append([data, flags])

    def result(self):
        blocks, order, texts, seen = [], [], {}, set()
        for block in self.blocks:
            if block["t"] == "h":
                text = " ".join(block["text"].split())
                if text:
                    blocks.append({"t": "h", "s": block["s"], "text": text})
            elif block["t"] == "b":
                if blocks and blocks[-1]["t"] != "b":
                    blocks.append(block)
            else:
                items = []
                for item in block["items"]:
                    runs = [[re.sub(r"\s+", " ", t), f] for t, f in item["runs"]]
                    if not "".join(t for t, _ in runs).strip():
                        continue
                    item["runs"] = runs
                    item["first"] = item["v"] not in seen
                    seen.add(item["v"])
                    if item["v"] not in texts:
                        order.append(item["v"])
                        texts[item["v"]] = []
                    texts[item["v"]].append("".join(t for t, _ in runs).strip())
                    items.append(item)
                if items:
                    items[0]["runs"][0][0] = items[0]["runs"][0][0].lstrip()
                    items[-1]["runs"][-1][0] = items[-1]["runs"][-1][0].rstrip()
                    blocks.append({"t": "p", "s": block["s"], "items": items})
        while blocks and blocks[-1]["t"] == "b":
            blocks.pop()
        verses = [{"v": v, "n": verse_number(v), "text": re.sub(r"\s+", " ", " ".join(texts[v])).strip()} for v in order]
        return {"blocks": blocks, "verses": verses}


def parse_chapter_html(html):
    parser = ChapterParser()
    parser.feed(html or "")
    parser.close()
    return parser.result()


def slim_text(j):
    """bible.com chapter JSON (or a saved .text.json) -> {"blocks", "verses", "copyright"}."""
    out = parse_chapter_html(j.get("content"))
    out["copyright"] = (j.get("copyright") or {}).get("text")
    return out


if __name__ == "__main__":
    import json
    import sys

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    for path in sys.argv[1:]:
        with open(path, encoding="utf-8") as f:
            chapter = slim_text(json.load(f))
        for verse in chapter["verses"]:
            print(f"{verse['n']:>5}  {verse['text']}")
