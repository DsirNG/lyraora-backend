import base64
import io
import random
from unittest.mock import patch
import unittest
import zipfile
from xml.etree import ElementTree as ET
from PIL import Image
from pptx import Presentation
from render import Deck, compile_deck
from page_scene import decode_assets, prepare_scene, scene_svg
from svg_safety import safe_svg

VECTOR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><defs><linearGradient id="g"><stop offset="0" stop-color="#ffcc80"/><stop offset="1" stop-color="#885500"/></linearGradient></defs><path fill="url(#g)" d="M20 180 L100 20 L180 180 Z"/></svg>'


def raster(format='PNG'):
    image = Image.new('RGB', (200, 100), '#cc4400')
    image.paste('#00cc88', (100, 0, 200, 100))
    data = io.BytesIO(); image.save(data, format=format)
    return base64.b64encode(data.getvalue()).decode()


def deck_input():
    return {'title': 'A designed deck', 'palette': {'background':'#102034','foreground':'#ffffff','muted':'#aabbcc','accent':'#ffcc88','surface':'#203040'}, 'assets':[
        {'key':'media:7','contentType':'image/png','data':raster()},
    ], 'slides':[{'title':'A unique composition', 'layout':'canvas', 'background':'#faf3e7', 'notes':'Editable notes', 'elements':[
        {'type':'image','assetId':7,'x':720,'y':0,'width':560,'height':720,'fit':'cover','alt':'A product image'},
        {'type':'shape','shape':'rect','x':40,'y':40,'width':300,'height':15,'fill':'#cc4400'},
        {'type':'text','text':'Real content, clear story','x':64,'y':140,'width':580,'height':180,'fontSize':54,'bold':True,'color':'#102034'},
        {'type':'svg','svg':VECTOR,'x':64,'y':400,'width':180,'height':180,'fit':'contain','alt':'A vector illustration'},
    ]}]}


class SceneTests(unittest.TestCase):
    def test_bleed_keeps_original_geometry_in_the_scene_and_native_export(self):
        data = deck_input()
        elements = data['slides'][0]['elements']
        elements[0].update(x=740)
        elements[1].update(x=-60, width=1400)
        elements[2].update(x=720, width=580)
        elements[3].update(y=600)
        result = compile_deck(Deck.model_validate(data))
        shapes = Presentation(io.BytesIO(base64.b64decode(result['pptx']))).slides[0].shapes
        self.assertLess(shapes[1].left, 0)
        self.assertEqual(len(result['previews']), 1)
        for raw, saved in zip(elements, result['source']['scenes'][0]['elements'], strict=True):
            for key in ('x', 'y', 'width', 'height'):
                self.assertEqual(saved[key], raw[key])
        for invalid in ({'x': 1280}, {'x': -560}, {'y': 720}, {'y': -720}, {'width': 2561}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                Deck.model_validate({**data, 'slides': [{'title': 'invalid', 'elements': [{**elements[0], **invalid}]}]})

    def test_shared_scene_preserves_image_crop_coordinates_editable_text_svg_and_notes(self):
        deck = Deck.model_validate(deck_input())
        scene = prepare_scene(deck, deck.slides[0], 0, decode_assets(deck.assets))
        self.assertNotIn('<circle', scene_svg(scene))
        self.assertEqual(scene['background'], '#faf3e7')
        result = compile_deck(deck)
        self.assertEqual(result['source']['scenes'][0]['elements'][0]['assetId'], 7)
        self.assertNotIn('assets', result['source']['deck'])
        self.assertEqual(result['quality']['visualReview'], 'agent-required')
        raw = base64.b64decode(result['pptx'])
        prs = Presentation(io.BytesIO(raw))
        slide = prs.slides[0]
        picture = slide.shapes[0]
        self.assertAlmostEqual(picture.left / 9525, 720, places=3)
        self.assertAlmostEqual(picture.width / 9525, 560, places=3)
        self.assertEqual(picture.image.blob, scene['elements'][0]['_png'])
        actual = [shape.text for shape in slide.shapes if shape.has_text_frame and shape.text]
        self.assertEqual(actual, scene['elements'][2]['_lines'])
        self.assertIn('Editable notes', slide.notes_slide.notes_text_frame.text)
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            vector = [v for v in archive.namelist() if v.endswith('.svg')]
            self.assertEqual(len(vector), 1)
            self.assertIn('linearGradient', archive.read(vector[0]).decode())
            self.assertIn('svgBlip', archive.read('ppt/slides/slide1.xml').decode())
            for name in archive.namelist():
                if name.endswith('.xml'):
                    ET.fromstring(archive.read(name))
        preview = Image.open(io.BytesIO(base64.b64decode(result['previews'][0])))
        self.assertEqual(preview.size, (960, 540))
        self.assertEqual(preview.getpixel((5,5))[:3], (250,243,231))

    def test_svg_viewport_fills_its_actual_box_instead_of_a_fixed_widescreen_viewport(self):
        value=deck_input()
        value['slides'][0]['elements']=[{'type':'svg','svg':VECTOR,'x':100,'y':100,'width':200,'height':500,'fit':'contain'}]
        deck=Deck.model_validate(value)
        el=prepare_scene(deck,deck.slides[0],0,decode_assets(deck.assets))['elements'][0]
        image=Image.open(io.BytesIO(el['_png']))
        self.assertEqual(image.size,(300,750))
        box=image.getbbox()
        self.assertGreater(box[2]-box[0],200)
        self.assertGreater(box[3]-box[1],200)
        self.assertIn(b'width="300" height="750"',el['_svg'])

    def test_raster_formats_are_decoded_and_cropped_identically(self):
        for format, mime in [('JPEG','image/jpeg'),('WEBP','image/webp'),('GIF','image/gif'),('PNG','image/png')]:
            value = deck_input(); value['assets'][0].update(data=raster(format),contentType=mime)
            deck = Deck.model_validate(value)
            assets = decode_assets(deck.assets)
            self.assertEqual(assets['media:7'].size,(200,100))
            el=prepare_scene(deck,deck.slides[0],0,assets)['elements'][0]
            self.assertEqual(Image.open(io.BytesIO(el['_png'])).size,(840,1080))

    def test_large_deck_shares_compact_photo_bytes_and_keeps_transparency_and_vectors(self):
        # Use a small fixture with a lower compression trigger, leaving all transport limits in force.
        assets = []
        for i in (1, 2, 3):
            pixels = random.Random(i).randbytes(320 * 180 * 3)
            image = Image.frombytes('RGB', (320, 180), pixels).convert('RGBA')
            if i == 3:
                image.putalpha(160)
            raw = io.BytesIO()
            image.save(raw, format='PNG')
            assets.append(dict(key=f'media:{i}', contentType='image/png', data=base64.b64encode(raw.getvalue()).decode()))
        photo = dict(type='image', x=0, y=0, width=320, height=180, assetId=1)
        elements = [photo, dict(photo, assetId=2), dict(photo, assetId=3), dict(photo, radius=24),
                    dict(photo, opacity=.75), dict(type='svg', svg=VECTOR, x=0, y=0, width=320, height=180)]
        slides = [dict(title='Photo', layout='canvas', elements=[el]) for el in elements]
        deck = Deck(title='Portfolio', assets=assets, slides=slides)
        original = compile_deck(deck)
        self.assertEqual(Presentation(io.BytesIO(base64.b64decode(original['pptx']))).slides[0].shapes[0].image.content_type, 'image/png')
        with patch('page_scene.PHOTO_COMPACT_THRESHOLD', 256 * 1024):
            result = compile_deck(deck)
        self.assertLess(len(result['pptx']), len(original['pptx']))
        prs = Presentation(io.BytesIO(base64.b64decode(result['pptx'])))
        pictures = [slide.shapes[0].image for slide in prs.slides]
        self.assertEqual([p.content_type for p in pictures], ['image/jpeg'] * 2 + ['image/png'] * 4)
        for picture in pictures[2:]:
            with Image.open(io.BytesIO(picture.blob)) as image:
                self.assertLess(image.getchannel('A').getextrema()[0], 255)
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(result['pptx']))) as archive:
            self.assertTrue(any(name.endswith('.svg') for name in archive.namelist()))
        # Independently use the actual embedded bytes to reproduce the preview.
        for picture, preview in zip(pictures[:2], result['previews']):
            import resvg_py
            data = base64.b64encode(picture.blob).decode()
            svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">'
                   '<rect width="1280" height="720" fill="#0B192B"/>'
                   f'<image x="0" y="0" width="320" height="180" href="data:image/jpeg;base64,{data}"/></svg>')
            expected = resvg_py.svg_to_bytes(svg_string=svg, width=960, height=540)
            self.assertEqual(base64.b64decode(preview), expected)

    def test_missing_or_corrupt_images_fail_before_a_result_exists(self):
        for assets in [[],[{'key':'media:7','contentType':'image/png','data':base64.b64encode(b'not an image').decode()}]]:
            value=deck_input(); value['assets']=assets
            with self.assertRaisesRegex(ValueError, 'PPT_ASSET_INVALID'):
                compile_deck(Deck.model_validate(value))

    def test_svg_rejects_active_external_and_oversized_content(self):
        for svg in ['<svg><script>alert(1)</script></svg>', '<svg><image href="https://x.test/p.png"/></svg>', '<svg><foreignObject/></svg>', '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg/>', '<svg viewBox="0 0 20 20"><path fill="url(https://x.test)"/></svg>']:
            with self.assertRaisesRegex(ValueError, 'PPT_SVG_INVALID'):
                safe_svg(svg)
        self.assertIn('linearGradient',safe_svg(VECTOR))

    def test_text_overflow_is_actionable_and_never_silently_truncated(self):
        value=deck_input(); value['slides'][0]['elements'][2].update(text='A long piece of information '*15,height=20)
        with self.assertRaisesRegex(ValueError, 'PPT_TEXT_FIT: page 1 element 3 needs'):
            compile_deck(Deck.model_validate(value))

    def test_small_text_overflow_is_tolerated_without_changing_font_size(self):
        value=deck_input()
        text_el=value['slides'][0]['elements'][2]
        text_el.update(text='第一行\n第二行\n第三行',width=400,height=100,fontSize=25)
        result=compile_deck(Deck.model_validate(value))
        rendered=result['source']['scenes'][0]['elements'][2]
        self.assertEqual(rendered['fontSize'],25)
        self.assertNotIn('warnings',result['quality'])

    def test_moderate_text_overflow_shrinks_font_slightly_and_keeps_all_text(self):
        value=deck_input()
        text_el=value['slides'][0]['elements'][2]
        text_el.update(text='第一行\n第二行\n第三行',width=400,height=93,fontSize=25)
        result=compile_deck(Deck.model_validate(value))
        rendered=result['source']['scenes'][0]['elements'][2]
        self.assertLess(rendered['fontSize'],25)
        self.assertGreaterEqual(rendered['fontSize'],22)
        self.assertEqual(rendered['text'],'第一行\n第二行\n第三行')
        self.assertEqual(len(result['quality']['warnings']),1)
        self.assertIn('page 1 element 3',result['quality']['warnings'][0])

    def test_different_compositions_do_not_get_automatic_cover_decoration(self):
        value=deck_input()
        value['slides'].append({'title':'A different composition','layout':'canvas','background':'#102034','elements':[
            {'type':'text','text':'A centered conclusion','x':180,'y':250,'width':920,'height':120,'fontSize':60,'align':'center','color':'#ffcc88'},
        ]})
        result=compile_deck(Deck.model_validate(value))
        self.assertEqual(len(result['previews']),2)
        self.assertNotEqual(result['previews'][0],result['previews'][1])
        self.assertEqual(len(result['source']['scenes'][1]['elements']),1)

    def test_gradient_and_shadow_reach_svg_preview_and_native_export(self):
        deck = Deck.model_validate({'title': 'Styled', 'slides': [{'title': 'Card', 'layout': 'canvas', 'elements': [
            {'type': 'shape', 'shape': 'rect', 'x': 40, 'y': 40, 'width': 400, 'height': 200, 'radius': 12,
             'gradient': ['#112233', '#aabbcc'], 'gradientAngle': 45, 'shadow': True},
        ]}]})
        scene = prepare_scene(deck, deck.slides[0], 0, decode_assets(deck.assets))
        svg = scene_svg(scene)
        self.assertIn('linearGradient', svg)
        self.assertIn('#112233', svg)
        self.assertIn('feGaussianBlur', svg)
        result = compile_deck(deck)
        raw = base64.b64decode(result['pptx'])
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            xml = archive.read('ppt/slides/slide1.xml').decode()
            self.assertIn('gradFill', xml)
            self.assertIn('outerShdw', xml)
            for name in archive.namelist():
                if name.endswith('.xml'):
                    ET.fromstring(archive.read(name))
        self.assertTrue(result['previews'][0])
        self.assertFalse(result['quality'].get('warnings'))

    def test_native_gradient_matches_preview_direction_and_opacity(self):
        deck = Deck(title='Gradients', slides=[dict(title='Cover', layout='canvas', background='#000000',
            elements=[dict(type='shape', x=320*i, y=0, width=320, height=720,
                           gradient=['#FF0000', '#0000FF'], gradientAngle=angle, opacity=opacity)
                      for i, (angle, opacity) in enumerate([(90, .4), (270, .7), (360, 0), (45, 1)])])])
        result = compile_deck(deck)
        preview = Image.open(io.BytesIO(base64.b64decode(result['previews'][0]))).convert('RGB')
        # Red at the top, blue at the bottom, both composited over black at 40%.
        self.assertAlmostEqual(preview.getpixel((120, 0))[0], 102, delta=1)
        self.assertAlmostEqual(preview.getpixel((120, 539))[2], 102, delta=1)
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(result['pptx']))) as archive:
            slide = ET.fromstring(archive.read('ppt/slides/slide1.xml'))
        ns = {'a': 'http://schemas.openxmlformats.org/drawingml/2006/main'}
        fills = slide.findall('.//a:gradFill', ns)
        self.assertEqual([int(fill.find('a:lin', ns).get('ang')) for fill in fills],
                         [5400000, 16200000, 0, 2700000])
        for fill, opacity in zip(fills, [40000, 70000, 0, 100000]):
            colors = fill.findall('a:gsLst/a:gs/a:srgbClr', ns)
            self.assertEqual([color.get('val') for color in colors], ['FF0000', '0000FF'])
            for color in colors:
                alpha = color.find('a:alpha', ns)
                self.assertEqual(int(alpha.get('val')) if alpha is not None else 100000, opacity)

    def test_invalid_gradient_is_rejected_before_render(self):
        with self.assertRaises(Exception):
            Deck.model_validate({'title': 'Bad', 'slides': [{'title': 'Card', 'layout': 'canvas', 'elements': [
                {'type': 'shape', 'shape': 'rect', 'x': 40, 'y': 40, 'width': 400, 'height': 200, 'gradient': ['#112233']},
            ]}]})


    def test_design_review_and_chinese_breaks(self):
        from render import design_review
        from page_scene import wrap_text
        self.assertEqual(wrap_text("客户成功，回访", 24, 97, False), ["客户成", "功，回访"])
        self.assertEqual(wrap_text("结语：以空间保存文脉，以阅读连接当下", 64, 920, True), ["结语：以空间保存文脉，", "以阅读连接当下"])
        scene = dict(elements=[dict(type="text", x=50, y=150+i*45, width=300, height=32,
                                    fontSize=14, text="small text on repeated slides") for i in range(4)])
        review = design_review([scene]*3)
        self.assertIn("page 1: small body text", review)
        self.assertIn("page 2: lower third unused", review)
        self.assertIn("page 3: repeated composition", review)

    def test_native_bar_workbook_and_canvas_edit_fallback(self):
        rows = []
        for i, label in enumerate(["A", "B"]):
            y = 200 + 160*i
            rows.extend([dict(type="text", x=58, y=y, width=250, height=36, fontSize=26, text=label),
                         dict(type="shape", x=320, y=y-9, width=345*(i+1), height=54, radius=3, fill="#CC4411"),
                         dict(type="text", x=1030, y=y, width=190, height=36, fontSize=26, bold=True, text=str(i+1))])
        deck = Deck(title="Report", slides=[dict(layout="canvas",title="Revenue",elements=rows,
                    chart=dict(points=[dict(label="A",value=1),dict(label="B",value=2)]))])
        def render():
            return Presentation(io.BytesIO(base64.b64decode(compile_deck(deck)["pptx"]))).slides[0]
        chart = render().shapes[0].chart
        self.assertEqual(tuple(chart.series[0].values), (1,2))
        self.assertTrue(chart.part.chart_workbook.xlsx_part.blob.startswith(b"PK"))
        deck.slides[0].elements[0].text = "changed"
        self.assertEqual(render().shapes[0].text, "changed")


    def test_review_samples_actual_pixels_and_skips_tight_frames(self):
        def audit(height, color):
            deck = Deck(title="Review",slides=[dict(layout="canvas",title="test",background="#000000",
                elements=[dict(type="shape",fill="#FFFFFF",x=0,y=100,width=800,height=200),
                          dict(type="text",text="An example paragraph",fontSize=15,x=60,y=140,
                               width=500,height=height,color=color)])])
            return compile_deck(deck)["quality"]["visualIssues"]
        issue, = audit(50, "#FFFFFF")
        self.assertEqual(issue["element"],1)
        self.assertEqual(issue["color"],"#000000")
        self.assertEqual(issue["contrast"],1)
        self.assertEqual(issue["fontSize"],18)
        self.assertEqual(audit(21, "#000000"),[])


if __name__ == '__main__':
    unittest.main()
