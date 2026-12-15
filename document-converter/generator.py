"""Create a structured DOCX locally; PDF always derives from that same document."""
import io
from urllib.parse import urlsplit
from docx import Document
from docx.shared import Cm, Pt
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from markdown_it import MarkdownIt
from converter import ConversionError, MAX_INPUT

MAX_CONTENT = 200_000
DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'


def inline(paragraph, tokens):
    bold = italic = strike = False
    link = None
    for token in tokens or []:
        kind = token.type
        if kind in ('strong_open', 'strong_close'): bold = kind.endswith('_open')
        elif kind in ('em_open', 'em_close'): italic = kind.endswith('_open')
        elif kind in ('s_open', 's_close'): strike = kind.endswith('_open')
        elif kind == 'link_open':
            candidate = token.attrGet('href') or ''
            link = candidate if urlsplit(candidate).scheme in ('https', 'http', 'mailto') else None
        elif kind == 'link_close': link = None
        elif kind in ('softbreak', 'hardbreak'): paragraph.add_run().add_break()
        elif kind in ('text', 'code_inline', 'image', 'html_inline'):
            text = token.content
            if kind == 'image': text = '[Image: ' + text + ']'
            run = paragraph.add_run(text)
            run.bold, run.italic, run.font.strike = bold, italic, strike
            if kind == 'code_inline': run.font.name = 'Liberation Mono'
            if link:
                relation = paragraph.part.relate_to(link, RT.HYPERLINK, is_external=True)
                element = OxmlElement('w:hyperlink')
                element.set(qn('r:id'), relation)
                paragraph._p.remove(run._r)
                element.append(run._r)
                paragraph._p.append(element)


def generate_docx(content, title=''):
    if not isinstance(content, str) or not content.strip() or len(content) > MAX_CONTENT:
        raise ConversionError('Invalid content')
    if not isinstance(title, str) or len(title) > 200:
        raise ConversionError('Invalid title')
    # WordprocessingML forbids these control characters. Never truncate content silently.
    if any(ord(c) < 32 and c not in '\n\r\t' for c in content + title):
        raise ConversionError('Invalid content')
    tokens = MarkdownIt('commonmark', {'html': False}).enable(['table', 'strikethrough']).parse(content)
    if len(tokens) > 20_000: raise ConversionError('Too many blocks')
    doc = Document()
    doc.core_properties.title = title
    doc.core_properties.author = 'DinQorAI'
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(2)
    section.left_margin = section.right_margin = Cm(2.2)
    for name in ['Normal', 'Title', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5', 'Heading 6']:
        style = doc.styles[name]
        style.font.name = 'Noto Sans CJK SC'
        style.element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), 'Noto Sans CJK SC')
    doc.styles['Normal'].font.size = Pt(11)
    doc.styles['Normal'].paragraph_format.space_after = Pt(7)
    doc.styles['Normal'].paragraph_format.line_spacing = 1.25
    paragraph = None
    lists = []
    quote = 0
    table = None
    cells = []
    column = 0
    for token in tokens:
        kind = token.type
        if kind in ('bullet_list_open', 'ordered_list_open'):
            lists.append({'ordered': kind == 'ordered_list_open', 'next': int(token.attrGet('start') or 1)})
        elif kind in ('bullet_list_close', 'ordered_list_close'): lists.pop()
        elif kind == 'blockquote_open': quote += 1
        elif kind == 'blockquote_close': quote -= 1
        elif kind == 'heading_open': paragraph = doc.add_heading('', level=int(token.tag[1]))
        elif kind == 'paragraph_open':
            if table is None:
                paragraph = doc.add_paragraph()
                if lists:
                    current = lists[-1]
                    paragraph.add_run((str(current['next']) + '. ') if current['ordered'] else '• ')
                    current['next'] += 1
                    paragraph.paragraph_format.left_indent = Cm(0.5 * len(lists))
                if quote: paragraph.paragraph_format.left_indent = Cm(0.7 * quote)
        elif kind == 'inline':
            if paragraph is None: paragraph = doc.add_paragraph()
            inline(paragraph, token.children)
        elif kind in ('fence', 'code_block'):
            paragraph = doc.add_paragraph()
            run = paragraph.add_run(token.content)
            run.font.name, run.font.size = 'Liberation Mono', Pt(9)
        elif kind == 'hr': doc.add_paragraph('─' * 30)
        elif kind == 'table_open': table = doc.add_table(rows=0, cols=0); table.style = 'Table Grid'
        elif kind == 'tr_open': cells = []; column = 0
        elif kind in ('th_open', 'td_open'):
            column += 1
            if column > 12: raise ConversionError('Too many columns')
            while len(table.columns) < column: table.add_column(Cm(16.6 / column))
            if column == 1:
                if len(table.rows) >= 2000: raise ConversionError('Too many rows')
                cells = table.add_row().cells
            else: cells = table.rows[-1].cells
            paragraph = cells[column - 1].paragraphs[0]
        elif kind == 'table_close': table = None; paragraph = None
    stream = io.BytesIO()
    doc.save(stream)
    result = stream.getvalue()
    if len(result) > MAX_INPUT: raise ConversionError('Document too large')
    return result


def generate(converter, payload):
    if not isinstance(payload, dict) or payload.get('format') not in ('docx', 'pdf'):
        raise ConversionError('Unsupported format')
    word = generate_docx(payload.get('content'), payload.get('title', ''))
    if payload['format'] == 'docx': return word, DOCX_TYPE, False
    pdf, cached = converter.convert(word, 'docx')
    return pdf, 'application/pdf', cached
