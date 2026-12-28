"""Read local reference files as geometry only. Never execute or copy slide content."""
from pathlib import Path
import sys, json, zipfile, re, statistics
from xml.etree import ElementTree as ET

def inspect(path):
    with zipfile.ZipFile(path) as z:
        size = ET.fromstring(z.read("ppt/presentation.xml")).find("{*}sldSz")
        scale = 1280/int(size.get("cx"))
        names = [n for n in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+.xml", n)]
        for name in names:
            slide = ET.fromstring(z.read(name))
            boxes = []
            for shape in slide.findall("./{*}cSld/{*}spTree/{*}sp"):
                offset = shape.find("./{*}spPr/{*}xfrm/{*}off")
                if offset is None or shape.find(".//{*}t") is None:
                    continue
                boxes.append(round(int(offset.get("x"))*scale))
            sizes = [round(int(e.get("sz"))*127*scale) for e in slide.findall(".//{*}rPr[@sz]")]
            if boxes and sizes:
                yield min(boxes),max(sizes),len(boxes)

def profile(folder):
    files = list(folder.glob("*.pptx"))
    rows = [r for p in files for r in inspect(p)]
    return dict(decks=len(files),samplePages=len(rows),
                medianInset=statistics.median(r[0] for r in rows),
                medianLargestText=statistics.median(r[1] for r in rows),
                medianTextBoxes=statistics.median(r[2] for r in rows))
if __name__ == "__main__":
    print(json.dumps({d:profile(Path(sys.argv[1])/d) for d in ("nova","imagetoppt","misc")},indent=2))
