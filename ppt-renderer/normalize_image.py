"""Decode bounded source images and rasterize inert SVGs without network access."""
import base64
import io
import re
from xml.etree import ElementTree as ET
import resvg_py
from PIL import Image, ImageOps
from svg_safety import safe_svg


def encode_photo(image):
    """Encode a fully opaque raster without carrying source metadata."""
    output = io.BytesIO()
    image.convert('RGB').save(output, format='JPEG', quality=93, optimize=True)
    return output.getvalue()


def normalize_image(payload):
    Image.MAX_IMAGE_PIXELS = 16000000
    raw = base64.b64decode(payload['data'], validate=True)
    if not raw or len(raw) > 8 * 1024 * 1024:
        raise ValueError('Image too large')
    if payload['contentType'] == 'image/svg+xml':
        vector = safe_svg(raw.decode('utf-8-sig'))
        root = ET.fromstring(vector)
        dims = [float(v) for v in re.split(r"[\s,]+", root.attrib["viewBox"].strip())]
        # Bound both axes before rasterization, including extreme SVG aspect ratios.
        scale = min(1600 / dims[2], 1600 / dims[3])
        raw = resvg_py.svg_to_bytes(svg_string=vector, width=max(1, round(dims[2] * scale)), height=max(1, round(dims[3] * scale)))
    with Image.open(io.BytesIO(raw)) as source:
        if source.format not in ('PNG', 'JPEG', 'WEBP', 'GIF') or source.width * source.height > 16000000:
            raise ValueError('Invalid image')
        image = ImageOps.exif_transpose(source).convert('RGBA')
        compact = payload.get('compact') is True
        # A thin transparent edge may disappear during resampling. Check the original alpha first.
        photo = compact and payload['contentType'] != 'image/svg+xml' and image.getchannel('A').getextrema() == (255, 255)
        limit = 1920 if compact else 2560
        image.thumbnail((limit, limit), Image.Resampling.LANCZOS)
        if photo:
            encoded = encode_photo(image)
        else:
            output = io.BytesIO()
            image.save(output, format='PNG', optimize=True)
            encoded = output.getvalue()
        if len(encoded) > 8 * 1024 * 1024:
            raise ValueError('Image too large')
        result = dict(data=base64.b64encode(encoded).decode(), width=image.width, height=image.height)
        if compact:
            result['contentType'] = 'image/jpeg' if photo else 'image/png'
        return result
