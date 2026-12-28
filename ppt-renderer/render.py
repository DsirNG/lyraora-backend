"""Compile bounded slide data through PPT Master's quality gate and native exporter."""
import base64
import io
from PIL import Image, ImageColor
import json
import os
import tempfile
import zipfile
from pathlib import Path

import resvg_py
from pydantic import BaseModel, ConfigDict, Field, HttpUrl
from page_scene import decode_assets, prepare_scene, prepare_scenes, public_scene, scene_svg
from scene_models import Asset, Element, Palette
from native_pptx import export_deck

REVISION = "b243a950e9f85998705551fb1b77c6459573ff39"
FONT = "Noto Sans CJK SC"


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=120)
    url: HttpUrl


class ContentBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")
    heading: str = Field(min_length=1, max_length=32)
    body: str = Field(min_length=1, max_length=100)


class ChartPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=24)
    value: float = Field(ge=0, le=1e12, allow_inf_nan=False)


class Chart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    unit: str = Field(default="", max_length=12)
    caption: str = Field(default="", max_length=100)
    points: list[ChartPoint] = Field(default_factory=list)


class Slide(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=70)
    layout: str = Field(default="bullets", pattern="^(canvas|cover|bullets|columns|cards|process|comparison|chart|closing)$")
    background: str | None = Field(default=None, pattern=r"^#[a-fA-F0-9]{6}$")
    elements: list[Element] = Field(default_factory=list, max_length=200)
    kicker: str = Field(default="", max_length=28)
    subtitle: str = Field(default="", max_length=80)
    takeaway: str = Field(default="", max_length=100)
    blocks: list[ContentBlock] = Field(default_factory=list)
    chart: Chart | None = None
    bullets: list[str] = Field(default_factory=list)
    notes: str = Field(default="", max_length=2000)
    sources: list[Source] = Field(default_factory=list)


class Deck(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=100)
    language: str = Field(default="zh-CN", pattern="^(zh-CN|en-US)$")
    # Theme ids are validated by the agent; the renderer only needs the resolved palette plus the legacy navy/paper fallback.
    theme: str = Field(default="navy", pattern=r"^[a-z][a-z0-9-]{0,31}$")
    palette: Palette | None = None
    assets: list[Asset] = Field(default_factory=list, max_length=200)
    slides: list[Slide] = Field(min_length=1, max_length=20)


def slide_svg(deck: Deck, slide: Slide, index: int) -> str:
    return scene_svg(prepare_scene(deck, slide, index, decode_assets(deck.assets)))

def design_review(scenes):
    """Advisory only. Exclude small captions and intentional title-only slides."""
    history = []
    findings = []
    for page, scene in enumerate(scenes, 1):
        elements = scene['elements']
        body = [e for e in elements if e['type'] == 'text' and 130 <= e['y'] < 610]
        if any(e['fontSize'] < 18 and len(e['text']) >= 12 for e in body):
            findings.append(f'page {page}: small body text')
        if len(body) >= 4 and all(e['y'] + e['height'] < 420 for e in elements if e['y'] < 610):
            findings.append(f'page {page}: lower third unused')
        signature = [(e['type'], round(e['x']/40), round(e['y']/40)) for e in elements]
        if len(body) >= 4 and history[-2:] == [signature, signature]:
            findings.append(f'page {page}: repeated composition')
        history.append(signature)
    return findings


def _light(rgb):
    channels = [v / 255 for v in rgb]
    r, g, b = [v / 12.92 if v <= .04045 else ((v+.055)/1.055)**2.4 for v in channels]
    return .2126*r + .7152*g + .0722*b


def visual_audit(scene, page, fonts):
    """Sample the rendered backdrop under actual text lines, including photos and gradients."""
    from page_scene import font, wrap_text
    elements = scene["elements"]
    if not any(e["type"] == "text" for e in elements):
        return []
    backdrop = dict(scene, elements=[e for e in elements if e["type"] != "text"])
    png = resvg_py.svg_to_bytes(svg_string=scene_svg(backdrop), width=640, height=360, font_files=fonts or None)
    image = Image.open(io.BytesIO(png)).convert("RGB")
    issues = []
    for index, e in enumerate(elements):
        if e["type"] != "text" or e["opacity"] != 1:
            continue
        face = font(e["fontSize"], e["bold"], e["fontFamily"])
        samples = []
        for n, line in enumerate(e["_lines"][:16]):
            if not line.strip():
                continue
            width = min(e["width"], face.getlength(line))
            left = e["x"] + (e["width"] - width)*{"left":0,"center":.5,"right":1}[e["align"]]
            for row in (.38, .78):
                y = int((e["y"]+(n+row)*e["_lineHeight"])/2)
                for col in range(16):
                    x = int((left+width*(col+.5)/16)/2)
                    if 0 <= x < 640 and 0 <= y < 360:
                        samples.append(_light(image.getpixel((x,y))))
        if not samples:
            continue
        def score(color):
            ink = _light(ImageColor.getrgb(color))
            ratios = sorted((max(ink,b)+.05)/(min(ink,b)+.05) for b in samples)
            return round(ratios[len(ratios)//10], 2)
        current = score(e["color"])
        limit = 3 if e["fontSize"] >= 24 else 4.5
        # Only grow prose within its original frame, without changing line breaks.
        target = None
        if 130 <= e["y"] < 610 and 12 <= e["fontSize"] < 18 and len(e["text"]) >= 12:
            # Prefer the type scale of sibling rows when the frame is large enough.
            peers = [int(t["fontSize"]) for t in elements if t["type"] == "text"
                     and (t["x"], t["width"], t["bold"], t["fontFamily"]) ==
                         (e["x"], e["width"], e["bold"], e["fontFamily"])
                     and 18 <= t["fontSize"] <= 24]
            for size in sorted(set(peers + [18]), reverse=True):
                if (len(e["_lines"]) * size * 1.35 <= e["height"]
                        and wrap_text(e["text"], size, e["width"], e["bold"], e["fontFamily"]) == e["_lines"]):
                    target = size
                    break
        if current < limit or target:
            best = max(("#FFFFFF","#101615","#000000"),key=score)
            issues.append(dict(page=page, element=index, contrast=current,
                               fontSize=target,
                               color=best if current < limit and score(best)>=limit and score(best)>current+.5 else None))
    return issues


def _preview_fonts():
    font_file = os.environ.get("PPT_PREVIEW_FONT")
    font_dir = os.environ.get("PPT_FONT_DIRECTORY")
    if font_file:
        return [font_file]
    return sorted(str(path) for path in Path(font_dir).glob("Noto*CJK-*.ttc")) if font_dir else []


def _page_preview(svg, fonts):
    return resvg_py.svg_to_bytes(svg_string=svg, width=960, height=540, font_files=fonts or None)


def review_pages(deck: Deck) -> dict:
    """Render the measured pages in order for ephemeral model input only."""
    fonts = _preview_fonts()
    previews = []
    for scene in prepare_scenes(deck):
        png = _page_preview(scene_svg(scene), fonts)
        # Keep even a 20-page photographic deck below 5 MiB before base64.
        with Image.open(io.BytesIO(png)) as image:
            rgb = image.convert("RGB")
            for quality in (90, 76, 60):
                output = io.BytesIO()
                rgb.save(output, format="JPEG", quality=quality)
                if output.tell() <= 256 * 1024:
                    break
            else:
                rgb.thumbnail((640, 360), Image.Resampling.LANCZOS)
                output = io.BytesIO()
                rgb.save(output, format="JPEG", quality=65)
            if output.tell() > 256 * 1024:
                raise ValueError("Review image too large")
            previews.append(base64.b64encode(output.getvalue()).decode("ascii"))
    return {"revision": REVISION, "previews": previews}


def compile_deck(deck: Deck, include_previews: bool = True) -> dict:
    with tempfile.TemporaryDirectory(prefix="dinqor-ppt-") as directory:
        project = Path(directory)
        (project / "metadata.json").write_text(json.dumps({
            "title": deck.title, "creator": "DinQorAI", "company": "DinQorAI", "language": deck.language,
        }, ensure_ascii=False), encoding="utf-8")
        (project / "svg_output").mkdir()
        (project / "notes").mkdir()
        previews, visual = [], []
        scenes = prepare_scenes(deck)
        fonts = _preview_fonts()
        for index, (slide, scene) in enumerate(zip(deck.slides, scenes)):
            svg = scene_svg(scene)
            name = f"slide_{index + 1:02d}"
            (project / "svg_output" / f"{name}.svg").write_text(svg, encoding="utf-8")
            notes = slide.notes + "\n\n" + "\n".join(f"{source.title}: {source.url}" for source in slide.sources)
            (project / "notes" / f"{name}.md").write_text(notes, encoding="utf-8")
            if include_previews:
                png = _page_preview(svg, fonts)
                previews.append(base64.b64encode(png).decode())
            if slide.layout == 'canvas' and len(visual) < 64:
                visual.extend(visual_audit(scene, index, fonts)[:64-len(visual)])
        export_deck(deck, project / "deck.pptx", scenes)
        pptx = (project / "deck.pptx").read_bytes()
        with zipfile.ZipFile(project / "deck.pptx") as archive:
            if len([name for name in archive.namelist() if __import__('re').fullmatch(r"ppt/slides/slide\d+\.xml", name)]) != len(deck.slides):
                raise RuntimeError("PPTX page count mismatch")
        warnings = [warning for scene in scenes for warning in scene.get("warnings", [])]
        quality = {"passed": True, "reportGenerated": False, "engine": "dinqor-scene-v2", "checks": ["text-fit", "asset-decode", "slide-count", "shared-scene"], "visualReview": "agent-required" if include_previews else "json-only"}
        quality['visualIssues'] = visual
        quality['designReview'] = design_review(scenes)
        if warnings:
            quality["warnings"] = warnings
        return {"revision": REVISION, "pptx": base64.b64encode(pptx).decode(), "previews": previews,
                "source": {"deck": deck.model_dump(mode="json", exclude={"assets"}), "scenes": [public_scene(scene) for scene in scenes]},
                "quality": quality}
