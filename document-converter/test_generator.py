import io
import os
import tempfile
import unittest
from unittest.mock import patch
from docx import Document
from fastapi.testclient import TestClient
import app as service
from converter import Converter, ConversionError
from generator import generate_docx

SAMPLE = '# 中文标题\n\n**Bold** and *italic* [link](https://example.com)\n\n3. first\n4. second\n\n| 列一 | Column |\n| --- | --- |\n| 中文 | END_MARKER |\n'


class GeneratorTests(unittest.TestCase):
    def test_structured_word_and_complete_content(self):
        data = generate_docx(SAMPLE, 'Sample')
        doc = Document(io.BytesIO(data))
        self.assertEqual(doc.paragraphs[0].style.name, 'Heading 1')
        self.assertEqual(doc.paragraphs[0].text, '中文标题')
        self.assertTrue(any(run.bold for p in doc.paragraphs for run in p.runs))
        self.assertEqual(doc.tables[0].cell(1, 1).text, 'END_MARKER')
        self.assertEqual(len(doc.tables[0].columns), 2)
        self.assertIn('3. first', [p.text for p in doc.paragraphs])
        self.assertEqual(doc.core_properties.title, 'Sample')

    def test_invalid_inputs(self):
        for content in ['', '  ', 'x' * 200001, '\x00bad', None]:
            with self.assertRaises(ConversionError): generate_docx(content)

    def test_authenticated_http_generation_and_same_docx_pdf_source(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, DOCUMENT_CONVERTER_TOKEN='test-token'):
            service.converter = Converter(folder)
            headers = {'Authorization': 'Bearer test-token'}
            with TestClient(service.app) as client:
                self.assertEqual(client.post('/v1/generate', json={'content': SAMPLE, 'format': 'docx'}).status_code, 401)
                self.assertEqual(client.get('/v1/info').status_code, 401)
                self.assertEqual(client.post('/v1/generate', headers=headers, json={'content': '', 'format': 'docx'}).status_code, 422)
                self.assertEqual(client.post('/v1/generate', headers=headers, content=b'not json').status_code, 400)
                word = client.post('/v1/generate', headers=headers, json={'content': SAMPLE, 'format': 'docx'})
                self.assertEqual(word.status_code, 200)
                self.assertEqual(Document(io.BytesIO(word.content)).tables[0].cell(1, 1).text, 'END_MARKER')
                with patch.object(service.converter, 'convert', return_value=(b'%PDF-1.7 sample', False)) as convert:
                    pdf = client.post('/v1/generate', headers=headers, json={'content': SAMPLE, 'format': 'pdf'})
                    self.assertEqual(pdf.status_code, 200)
                    self.assertEqual(pdf.headers['content-type'], 'application/pdf')
                    original, extension = convert.call_args.args
                    self.assertEqual(extension, 'docx')
                    self.assertEqual(Document(io.BytesIO(original)).tables[0].cell(1, 1).text, 'END_MARKER')
            service.converter = None


if __name__ == '__main__': unittest.main()
