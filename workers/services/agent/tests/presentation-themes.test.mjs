import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePresentationDeck } from '../.test-build/services/agent-presentation-validation.js';
import { PRESENTATION_THEMES, THEME_IDS, themeById, themeListDescription } from '../.test-build/services/agent-presentation-themes.js';
import { createPresentationTools } from '../.test-build/services/agent-presentation-tool-adapters.js';

const slide = { title: '封面', layout: 'canvas', elements: [{ type: 'text', x: 0, y: 0, width: 600, height: 100, text: '标题' }] };

test('every built-in theme is accepted; new themes resolve their palette', () => {
  assert.equal(PRESENTATION_THEMES.length, 8);
  assert.equal(new Set(THEME_IDS).size, 8);
  for (const theme of PRESENTATION_THEMES) {
    const deck = parsePresentationDeck({ title: 't', theme: theme.id, slides: [slide] });
    assert.equal(deck.theme, theme.id);
    if (theme.id === 'navy' || theme.id === 'paper') assert.equal(deck.palette, undefined);
    else assert.deepEqual(deck.palette, theme.palette);
  }
});

test('omitted theme defaults to navy and keeps the renderer default palette', () => {
  const deck = parsePresentationDeck({ title: 't', slides: [slide] });
  assert.equal(deck.theme, 'navy');
  assert.equal(deck.palette, undefined);
});

test('accent overrides only the accent color of the selected theme', () => {
  const deck = parsePresentationDeck({ title: 't', theme: 'graphite', accent: '#FF0000', slides: [slide] });
  assert.deepEqual(deck.palette, { ...themeById('graphite').palette, accent: '#FF0000' });
  assert.throws(() => parsePresentationDeck({ title: 't', accent: 'red', slides: [slide] }), /元素格式无效/);
});

test('explicit palette wins over theme and accent', () => {
  const palette = { background: '#000000', foreground: '#FFFFFF', muted: '#888888', accent: '#123456', surface: '#111111' };
  const deck = parsePresentationDeck({ title: 't', theme: 'vivid', accent: '#FF0000', palette, slides: [slide] });
  assert.deepEqual(deck.palette, palette);
});

test('unknown theme is rejected and the schema enum stays in sync with the theme list', () => {
  assert.throws(() => parsePresentationDeck({ title: 't', theme: 'neon', slides: [slide] }), /语言或主题/);
  const create = createPresentationTools({}, async()=>{}, undefined, undefined, '总结').get('create_presentation').definition();
  assert.deepEqual(create.parameters.properties.theme.enum, THEME_IDS);
  assert.match(create.parameters.properties.theme.description, /商务深蓝/);
  assert.match(create.parameters.properties.theme.description, /vivid 插画活力/);
  assert.equal(create.parameters.properties.accent.pattern, '^#[a-fA-F0-9]{6}$');
  assert.match(themeListDescription(), /forest 学术墨绿/);
});
