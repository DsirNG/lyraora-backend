"""Export shared scenes as editable shapes/text and replaceable raster/vector pictures."""
import io
from pathlib import Path
from lxml import etree
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.oxml.xmlchemy import OxmlElement
from pptx.opc.package import Part
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.util import Inches, Pt
from page_scene import FONT, picture_bytes, prepare_scenes


def units(px):
    return Inches(px / 96)


def rgb(value):
    return RGBColor.from_string(value.lstrip('#'))


def alpha(color_node, opacity):
    if opacity != 1:
        child = OxmlElement('a:alpha')
        child.set('val', str(round(opacity * 100000)))
        color_node.append(child)


def add_shadow(shape):
    """Soft outer shadow shared with the SVG preview filter (blur 6px, offset 4px, 22% black)."""
    effect = OxmlElement('a:effectLst')
    shadow = OxmlElement('a:outerShdw')
    shadow.set('blurRad', str(int(10 * 9525)))
    shadow.set('dist', str(int(4 * 9525)))
    shadow.set('dir', '5400000')
    shadow.set('algn', 'tl')
    shadow.set('rotWithShape', '0')
    color = OxmlElement('a:srgbClr'); color.set('val', '000000')
    alpha_node = OxmlElement('a:alpha'); alpha_node.set('val', '22000'); color.append(alpha_node)
    shadow.append(color); effect.append(shadow)
    shape._element.spPr.append(effect)


def native_bars(slide, item, elements):
    """Only upgrade intact preset rows. Edited or unrelated canvas shapes stay editable."""
    if item.layout != 'canvas' or not item.chart or not 2 <= len(item.chart.points) <= 8:
        return set()
    points = item.chart.points
    bars = [i for i, e in enumerate(elements) if e['type'] == 'shape' and e.get('radius') == 3 and e['x'] == 320]
    if len(bars) != len(points) or not bars[0] or bars[-1]+1 >= len(elements):
        return set()
    # Keep spreadsheet formulas and automatic URL conversion out of the embedded workbook.
    if any(s.startswith(('=', '{=', 'http:', 'https:', 'mailto:', 'ftp:')) for s in [item.title, *(p.label for p in points)]):
        return set()
    first = elements[bars[0]]
    maximum = max(1, max(p.value for p in points))
    step = elements[bars[1]]['y'] - first['y']
    if step < 30 or step > 220 or '"' in item.chart.unit:
        return set()
    for n, (i, point) in enumerate(zip(bars, points)):
        label, bar, value = elements[i-1:i+2]
        if (label['type'] != 'text' or value['type'] != 'text'
                or bar.get('shape') != 'rect' or bar.get('shadow') or bar.get('gradient') or bar.get('stroke')
                or any(e['opacity'] != 1 for e in (label, bar, value))
                or label['width'] != 250 or value['width'] != 190 or label['bold'] or not value['bold']
                or label['color'] != value['color'] or label['fontSize'] != value['fontSize']
                or i != bars[0]+3*n or label['text'] != point.label or label['x'] != 58
                or value['x'] != 1030 or value['text'] != f'{point.value:g}{item.chart.unit}'
                or bar['width'] != max(2, int(690 * point.value / maximum + .5))
                or bar['y'] != first['y'] + n*step or bar['height'] != first['height']
                or bar.get('fill') != first.get('fill') or not bar.get('fill')
                or any(abs(t['y']+t['height']/2-bar['y']-bar['height']/2)>2 for t in (label,value))):
            return set()
    data = CategoryChartData()
    data.categories = [point.label for point in points]
    fmt = '0.##########' if any(p.value % 1 for p in points) else '0'
    if item.chart.unit:
        fmt += '"' + item.chart.unit + '"'
    data.add_series(item.title, [p.value for p in points], number_format=fmt)
    top = first['y'] - (step-first['height'])/2
    chart = slide.shapes.add_chart(XL_CHART_TYPE.BAR_CLUSTERED, units(58), units(top),
                                   units(1164), units(step*len(points)), data).chart
    chart.has_legend = False
    chart.has_title = False
    chart.value_axis.visible = False
    chart.value_axis.has_major_gridlines = False
    chart.value_axis.minimum_scale = 0
    chart.category_axis.reverse_order = True
    chart.category_axis.format.line.fill.background()
    chart.series[0].format.fill.solid()
    chart.series[0].format.fill.fore_color.rgb = rgb(first['fill'])
    plot = chart.plots[0]
    plot.gap_width = max(0, min(500, round(100*(step/first['height']-1))))
    plot.has_data_labels = True
    labels = plot.data_labels
    labels.show_value = True
    labels.position = XL_LABEL_POSITION.OUTSIDE_END
    labels.number_format = fmt
    for font in (labels.font, chart.category_axis.tick_labels.font):
        font.name = label['fontFamily']
        font.size = Pt(label['fontSize']*.75)
        font.color.rgb = rgb(label['color'])
    return set(range(bars[0]-1, bars[-1]+2))


def export_deck(deck, output: Path, scenes=None):
    if scenes is None:
        scenes = prepare_scenes(deck)
    prs = Presentation()
    prs.core_properties.title = deck.title
    prs.core_properties.author = 'DinQorAI'
    prs.slide_width, prs.slide_height = units(1280), units(720)
    for item, scene in zip(deck.slides, scenes):
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = rgb(scene['background'])
        replaced = native_bars(slide, item, scene['elements'])
        for i, el in enumerate(scene['elements']):
            if i in replaced:
                continue
            x, y, w, h = (units(el[k]) for k in ('x', 'y', 'width', 'height'))
            opacity = el.get('opacity', 1)
            if el['type'] == 'text':
                # The same measured lines drive preview and export, never two independent layouts.
                for n, line in enumerate(el['_lines']):
                    box = slide.shapes.add_textbox(x, y + units(n * el['_lineHeight']), w, units(el['_lineHeight']))
                    frame = box.text_frame
                    frame.clear()
                    frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
                    frame.word_wrap = False
                    frame.vertical_anchor = MSO_ANCHOR.TOP
                    paragraph = frame.paragraphs[0]
                    paragraph.alignment = {'left': PP_ALIGN.LEFT, 'center': PP_ALIGN.CENTER, 'right': PP_ALIGN.RIGHT}[el['align']]
                    paragraph.space_before = paragraph.space_after = Pt(0)
                    run = paragraph.add_run()
                    run.text = line
                    run.font.name = el.get('fontFamily', FONT)
                    run.font.size = Pt(el['fontSize'] * .75)
                    run.font.bold = el['bold']
                    run.font.color.rgb = rgb(el['color'])
                    ea = OxmlElement('a:ea'); ea.set('typeface', el.get('fontFamily', FONT)); run._r.get_or_add_rPr().append(ea)
                    alpha(run._r.get_or_add_rPr().solidFill.srgbClr, opacity)
            elif el['type'] == 'shape':
                kind = el.get('shape', 'rect')
                if kind == 'line':
                    shape = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, x, y, x + w, y + h)
                else:
                    shape = slide.shapes.add_shape(MSO_SHAPE.OVAL if kind == 'ellipse' else MSO_SHAPE.ROUNDED_RECTANGLE if el.get('radius') else MSO_SHAPE.RECTANGLE, x, y, w, h)
                    if kind == 'rect' and el.get('radius'):
                        shape.adjustments[0] = min(.5, el['radius'] / min(el['width'], el['height']))
                    if el.get('gradient'):
                        shape.fill.gradient()
                        stops = shape.fill.gradient_stops
                        for stop, color in zip(stops, el['gradient']):
                            stop.color.rgb = rgb(color)
                            alpha(stop._element.srgbClr, opacity)
                        # Scene angles increase clockwise, python-pptx uses counterclockwise degrees.
                        shape.fill.gradient_angle = -el.get('gradientAngle', 90) % 360
                    elif el.get('fill'):
                        shape.fill.solid(); shape.fill.fore_color.rgb = rgb(el['fill'])
                        alpha(shape._element.spPr.solidFill.srgbClr, opacity)
                    else:
                        shape.fill.background()
                if el.get('stroke'):
                    shape.line.color.rgb = rgb(el['stroke'])
                    shape.line.width = Pt(el.get('strokeWidth', 1) * .75)
                    alpha(shape._element.spPr.ln.solidFill.srgbClr, opacity)
                else:
                    shape.line.fill.background()
                if el.get('shadow'):
                    add_shadow(shape)
            else:
                picture = slide.shapes.add_picture(io.BytesIO(picture_bytes(el)), x, y, w, h)
                picture._element.nvPicPr.cNvPr.set('descr', el.get('alt', ''))
                if el.get('_svg'):
                    package = prs.part.package
                    vector = Part(package.next_partname('/ppt/media/vector%d.svg'), 'image/svg+xml', package, el['_svg'])
                    relation = slide.part.relate_to(vector, RT.IMAGE)
                    ext_list = OxmlElement('a:extLst')
                    ext = OxmlElement('a:ext'); ext.set('uri', '{96DAC541-7B7A-43D3-8B79-37D633B846F1}')
                    svg_blip = etree.Element('{http://schemas.microsoft.com/office/drawing/2016/SVG/main}svgBlip', nsmap={'asvg': 'http://schemas.microsoft.com/office/drawing/2016/SVG/main'})
                    svg_blip.set('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed', relation)
                    ext.append(svg_blip); ext_list.append(ext)
                    picture._element.blipFill.blip.append(ext_list)
        notes = item.notes
        if item.sources:
            notes += '\n\n' + '\n'.join(f'{s.title}: {s.url}' for s in item.sources)
        if notes:
            slide.notes_slide.notes_text_frame.text = notes
    prs.save(output)
